import {decorate,filmArtwork} from './covers.js';
import {validKey,relatedLink,releaseLink,siteName,platform,thumbnail} from '../release.js';
import {tastePicker} from '/feed/taste.js';
import {categories} from '../genres.js';
'use strict';

const $ = id => document.getElementById(id);
const element = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
function button(cls, label, handler) {
  const node = element('button', cls, label);
  node.type = 'button';
  node.onclick = handler;
  return node;
}
function symbol(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
const icon = name => symbol('i-' + name);
const pressed = (node, value) => node.setAttribute('aria-pressed', String(value));
const count = n => n.toLocaleString('ru-RU');
const ru = new Intl.PluralRules('ru-RU');
const plural = (n, one, few, many) => n + ' ' + ({one, few, many})[ru.select(n)];
const starters = [
  ['2571', 'Матрица'], ['4306', 'Шрек'], ['1721', 'Титаник'], ['109487', 'Интерстеллар'],
  ['296', 'Криминальное чтиво'], ['356', 'Форрест Гамп']
];
const original = movie => movie.publisherTitle || movie.title.replace(/^(.+), (The|An|A)$/, '$2 $1');
const nameOf = movie => movie.ruTitle || original(movie);
const meta = movie => [movie.year, ...movie.genres.map(g => categories[g] || g)].filter(Boolean).join(' · ');
const rating = movie => movie.rating?.toLocaleString('ru-RU', {minimumFractionDigits: 1, maximumFractionDigits: 2});
const dataset = movie => movie.ratingDataset === 'ml-32m' ? 'MovieLens 32M' : 'MovieLens';
const votes = movie => count(movie.ratingsCount) + ' ' +
  ({one:'оценка',few:'оценки',many:'оценок'})[ru.select(movie.ratingsCount)];
const initial = new URLSearchParams(location.search);
const releaseYear = key => /^[1-9]\d{3}$/.test(initial.get(key)) ? initial.get(key) : '';
const since = releaseYear('since'), until = releaseYear('until');
let linkedMovie = initial.get('movie');
const sceneParam = initial.get('scene');
const linkedScene = validKey(sceneParam) ? sceneParam : null;
const state = {
  q: (initial.get('q') || '').slice(0, 90), genre: initial.get('genre') || '',
  period: (since || until) && !(since && until && since > until) ? since + ':' + until : '',
  official: initial.get('official') === '1',
  onlyClips: initial.get('onlyClips') === '1' && initial.get('official') !== '1',
  mode: initial.get('mode') === 'popular' ? 'popular' : 'personal',
  profile: [], showcase: [], items: [], total: 0
};
let spotlight, reading = 0, saving = false, toastTimer, compareRequest = 0;
const manual = movie => state.profile.find(p => (p.id === movie.id || p.aliases?.includes(movie.id)) && p.origin === 'manual')?.weight || 0;
const footage = movie => state.showcase.find(job => String(job.sourceId) === movie.id);
const clipCount = movie => state.showcase.reduce((n, job) =>
  n + (String(job.sourceId) === movie.id ? job.count : 0), 0);

// Send only an opaque profile tag to sibling tabs. The server verifies the
// session cookie on each read and write, including in an embedded preview.
const changes = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cinatra:feed:change') : null;
let profileTag, staleProfile = false;
async function api(path, options = {}) {
  const expected = profileTag;
  const headers = {...options.headers, 'X-Feed-Profile': expected || 'current'};
  if (window.self !== window.top) headers['X-Feed-Embed'] = '1';
  const send = () => fetch(path, {...options, headers});
  let res = await send();
  if (res.status === 428 && !expected && !options.method) res = await send();
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error || 'Не удалось получить ответ. Попробуйте ещё раз.'), {status:res.status});
  profileTag ||= res.headers.get('x-feed-profile');
  return data;
}
async function catalog({ q = state.q, genre = state.genre, mode = state.mode, limit = 24, offset = 0, channel, signal, cardsOnly = false } = {}) {
  const params = new URLSearchParams({q, genre, mode, limit, offset});
  if (cardsOnly) params.set('view','cards');
  includePeriod(params);
  if (channel) {
    params.delete('q');
    params.set('channel', channel);
  }
  if (state.official) params.set('official','1');
  else if (state.onlyClips) params.set('onlyClips','1');
  const data = await api('/api/movies?' + params, {signal});
  if (!data.available) throw new Error('Данные MovieLens сейчас недоступны.');
  return data;
}
function errorText(error) {
  return error instanceof TypeError || error instanceof SyntaxError
    ? 'Проверьте соединение и попробуйте ещё раз.' : error.message;
}
function dismiss() {
  $('toast').hidden = true;
  clearTimeout(toastTimer);
}
function notify(text, undo) {
  dismiss();
  const top = ['confirm', 'confirmClear', 'details', 'comparison', 'profile', 'saved'].map($).find(d => d.open);
  (top || document.body).append($('toast'));
  $('message').textContent = text;
  $('undo').hidden = !undo;
  $('undo').onclick = undo;
  $('toast').hidden = false;
  toastTimer = setTimeout(dismiss, undo ? 8200 : 5000);
}
$('dismiss').onclick = dismiss;
for (const close of document.querySelectorAll('[data-close]')) {
  close.onclick = () => close.closest('dialog').close();
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('close', () => {
    if (dialog.contains($('toast'))) dismiss();
  });
}
function imageFor(job) {
  const img = element('img');
  img.alt = '';
  // Hundreds of local thumbs can be below the catalogue, inside a
  // horizontal carousel or in a gallery. Fetch them as they approach.
  img.loading = 'lazy';
  img.decoding = 'async';
  img.onerror = () => img.hidden = true;
  img.src = job.poster;
  return img;
}
function links(job, inline = false) {
  const row = element('div', 'actions');
  const watch = element('a', inline ? 'action' : 'action primary', inline ? 'В ленту' : 'Смотреть клипы');
  watch.prepend(icon('play'));
  const query = '?job=' + encodeURIComponent(job.jobId);
  watch.href = '/feed/' + query;
  row.append(watch);
  if (!job.shared) {
    const studio = element('a', 'action', 'В студию');
    studio.prepend(icon('film'));
    studio.href = '/' + query;
    row.append(studio);
  }
  return row;
}
function attribution(job) {
  const link = /^https?:\/\//i.test(job.url);
  const credit = element(link ? 'a' : 'span', 'credit', job.credit);
  if (link) {
    credit.href = job.url;
    credit.target = '_blank';
    credit.rel = 'noopener noreferrer';
  }
  return credit;
}
function revealThumb(strip, item) {
  strip.scrollLeft += item.getBoundingClientRect().left - strip.getBoundingClientRect().left
    + (item.offsetWidth - strip.clientWidth) / 2;
}
function rankingMode(personalized) {
  if (state.mode === 'popular') return 'Без истории';
  return personalized ? 'Для вас' : 'Стартовая подборка';
}
function chooseSpotlight(job, jobs, explicit = true) {
  if (explicit) spotlight = job.jobId;
  const copy = element('div', 'hero-copy');
  const category = element('div', 'collection');
  const rank = job.sourceRank ? ' · №' + job.sourceRank : '';
  const mode = rankingMode(state.videoRanking?.personalized);
  category.append(element('span', 'overline shelf-mode', (mode === 'Для вас' ? 'Видео для вас' : mode) + rank));
  if (jobs.length > 1) {
    const picker = element('label', 'collection-picker');
    const select = element('select');
    select.id = 'chooseVideo';
    select.setAttribute('aria-label', 'Выбрать видео из коллекции');
    for (const video of jobs) {
      const source = video.shared ? ' · Общий доступ' : video.private ? ' · Ваше видео' : '';
      const position = video.sourceRank ? video.sourceRank + '. ' : '';
      select.add(new Option(position + video.title + source, video.jobId));
    }
    select.value = job.jobId;
    select.onchange = () => {
      chooseSpotlight(jobs[select.selectedIndex], jobs);
      $('chooseVideo').focus({preventScroll:true});
    };
    picker.append(icon('film'), 'Все видео · ' + jobs.length, icon('down'), select);
    category.append(picker);
    if (!state.q) category.append(compareButton('compareVideos', 'Сравнить места', () =>
      compareVideoOrder({items:jobs, current:job, pick:index => {
        chooseSpotlight(jobs[index],jobs);
        $('compareVideos').focus({preventScroll:true});
      }})));
  }
  const origin = job.shared ? 'Общий доступ · ' : job.private ? 'Ваше видео · ' : '';
  const title = element('h2');
  if (job.sourceId) {
    const info = button('spotlight-title', job.title, async () => {
      info.disabled = true;
      try {
        const data = await catalog({q: job.sourceId, genre: '', limit: 1, cardsOnly:true});
        if (!info.isConnected) return;
        const movie = data.items.find(m => m.id === job.sourceId);
        if (movie) details(movie, job.lead.jobId, job.clipId);
        else notify('Для этого фильма нет данных MovieLens.');
      } catch (e) {
        notify(errorText(e));
      } finally {
        info.disabled = false;
      }
    });
    info.setAttribute('aria-label', 'О фильме «' + job.title + '»');
    info.setAttribute('aria-haspopup', 'dialog');
    info.title = 'Оценки MovieLens и похожие фильмы';
    info.append(icon('info'));
    title.append(info);
  } else {
    title.textContent = job.title;
  }
  const actions = links(job.lead);
  if (job.parts?.length > 1 && job.sourceId) {
    const showFilm = button('action primary', 'Все сцены · ' + job.count, () => title.querySelector('button').click());
    showFilm.prepend(icon('play'));
    actions.firstElementChild.replaceWith(showFilm);
  } else if (job.parts?.length > 1) {
    const select = element('select','episode-picker');
    select.setAttribute('aria-label', 'Часть фильма');
    for (const part of job.parts) select.add(new Option('Смотреть с ' + sceneTime(part.sourceStartSec || 0), part.jobId));
    select.onchange = () => { location.href = '/feed/?job=' + encodeURIComponent(select.value); };
    actions.append(select);
  }
  if (job.sourceId) actions.append(bookmark({id: job.sourceId, title: job.title}));
  copy.append(category, title);
  const context = element('div', 'shelf-context');
  const leader = job.clipTitle ? ' · Сначала «' + job.clipTitle + '»' : '';
  context.append(element('b','',origin + plural(job.count, 'сцена', 'сцены', 'сцен') + leader));
  if (job.reason) context.append(element('p','shelf-reason',job.reason));
  copy.append(context, actions);
  if (job.credit) copy.append(attribution(job));
  $('showcase').replaceChildren(imageFor(job), copy);
  for (const b of $('previews').children) {
    pressed(b, b.dataset.job === job.jobId);
    if (b.dataset.job === job.jobId) revealThumb($('previews'), b);
  }
}
// Different windows of a film retain independent timelines, but share one shelf slot.
function shelf(entries) {
  const groups = new Map();
  for (const job of entries) {
    const key = job.shared || job.private ? job.jobId : job.shelfId || job.jobId;
    if (groups.has(key)) {
      const group = groups.get(key);
      group.count += job.count;
      group.parts.push(job);
    }
    else groups.set(key, {...job, jobId:key, lead:job, parts: [job]});
  }
  return [...groups.values()];
}
function renderShowcase() {
  // The clip filter narrows MovieLens results, but standalone videos stay in the collection.
  const jobs = state.official || state.period ? [] : shelf(state.q
    ? state.showcase.filter(job => state.items.some(m => m.id === job.sourceId)) : state.showcase);
  // Only lead with the player collection when playback is the requested
  // format. The full catalogue starts with its own ranked results.
  const shelfParent=$(state.onlyClips?'clipShelf':'playerShelf');
  if($('feature').parentNode!==shelfParent)shelfParent.append($('feature'));
  $('feature').hidden = !jobs.length;
  if (!jobs.length) {
    $('showcase').replaceChildren();
    $('previews').replaceChildren();
    return;
  }
  $('previews').hidden = jobs.length <= 1;
  $('previews').replaceChildren(...jobs.map(job => {
    const b = button('', null, () => chooseSpotlight(job, jobs));
    b.dataset.job = job.jobId;
    const rank = job.sourceRank ? 'Место ' + job.sourceRank + '. ' : '';
    b.setAttribute('aria-label', rank + 'Показать «' + job.title + '»');
    b.title = job.title;
    b.append(imageFor(job));
    if (job.sourceRank) b.append(element('b','thumb-rank',job.sourceRank));
    return b;
  }));
  chooseSpotlight(jobs.find(job => job.jobId === spotlight) || jobs[0], jobs, false);
}

function cover(movie, small = false) {
  const node = element('span', small ? 'mini' : 'poster');
  const job = footage(movie);
  const seed = Math.imul(Number(movie.id), 2654435761) >>> 0;
  if (job) {
    node.append(imageFor(job));
  } else {
    decorate(node, movie);
    filmArtwork(node, movie, {size:small?300:780});
  }
  if (small) return node;
  if (state.official && !movie.backdrop && movie.officialPreview) node.append(still(movie.officialPreview));
  const title = nameOf(movie);
  const label = element('span', 'label', title);
  if (seed % 3 === 1) label.classList.add('serif');
  if (title.length > 22 || title.split(/\s+/u).some(word => word.length >= 13)) label.classList.add('long');
  const badges = element('span', 'badges');
  if (movie.rating != null) {
    const score = element('b', '', rating(movie));
    score.prepend(icon('star'));
    score.title = dataset(movie) + ' · ' + rating(movie) + ' из 5 · ' + votes(movie);
    badges.append(score);
  }
  if (job) {
    const n = clipCount(movie);
    const clips = element('b', 'has-clips');
    clips.title = plural(n, 'клип', 'клипа', 'клипов');
    clips.append(icon('play'), element('span', '', n), element('span', 'clip-unit', clips.title.split(' ')[1]));
    badges.append(clips);
  }
  if (movie.officialCount && (!job || state.official)) {
    const link = element('b', 'online-count', (movie.officialPlatform || 'Сцены') + ' · ' + movie.officialCount);
    link.title = plural(movie.officialCount,'сцена','сцены','сцен') + ' на сайте издателя';
    badges.append(link);
  }
  node.append(label, badges);
  return node;
}

// Bookmarks are private to this browser. Only MovieLens IDs survive a reload;
// unlike ratings, these actions never call the recommendations signals API.
const savedKey = 'cinatra.watchlist.v1';
const savedLimit = 100;
let savedIds = readBookmarks(), savedRequest = 0, savedMovies = new Map();
function readBookmarks() {
  try {
    const entries = JSON.parse(localStorage.getItem(savedKey) || '[]');
    if (!Array.isArray(entries)) return [];
    const valid = entries.filter(id => typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id));
    return [...new Set(valid)].slice(0, savedLimit);
  } catch {
    return [];
  }
}
function styleBookmark(b) {
  const on = savedIds.includes(b.dataset.bookmark);
  const text = on ? 'Убрать из «Посмотреть позже»' : 'Посмотреть позже';
  pressed(b, on);
  b.title = text + ' · ' + b.dataset.name;
  b.setAttribute('aria-label', b.title);
  const label = b.querySelector('span');
  if (label) label.textContent = on ? 'В закладках' : text;
}
function bookmark(movie, label = false) {
  const b = button(label ? 'action bookmark' : 'icon bookmark', null, () => toggleBookmark(movie));
  b.dataset.bookmark = movie.id;
  b.dataset.name = nameOf(movie);
  b.append(icon('bookmark'));
  if (label) b.append(element('span'));
  styleBookmark(b);
  return b;
}
function syncBookmarks() {
  $('savedCount').textContent = savedIds.length;
  $('openSaved').setAttribute('aria-label', 'Посмотреть позже · ' + plural(savedIds.length, 'фильм', 'фильма', 'фильмов'));
  $('openSaved').classList.toggle('has-saved', savedIds.length > 0);
  document.querySelectorAll('[data-bookmark]').forEach(styleBookmark);
  if ($('saved').open) renderSaved();
}
function commitBookmarks(ids, notice, undo = true) {
  if (ids.length > savedLimit) {
    notify('В списке уже 100 фильмов. Уберите один, чтобы добавить новый.');
    return;
  }
  const before = savedIds;
  try {
    if (ids.length) localStorage.setItem(savedKey, JSON.stringify(ids));
    else localStorage.removeItem(savedKey);
  } catch {
    notify('Не удалось изменить список. Проверьте настройки хранения данных сайта.');
    return;
  }
  savedIds = ids;
  syncBookmarks();
  notify(notice, undo ? () => commitBookmarks(before, 'Действие отменено', false) : null);
}
function toggleBookmark(movie) {
  const added = !savedIds.includes(movie.id);
  const ids = added ? [movie.id, ...savedIds] : savedIds.filter(id => id !== movie.id);
  commitBookmarks(ids, (added ? 'В «Посмотреть позже» · ' : 'Убрали из списка · ') + nameOf(movie));
}
function loadStored() {
  const ids = readBookmarks();
  if (ids.join() === savedIds.join()) return;
  dismiss();
  if ($('confirmClear').open) $('confirmClear').close();
  savedIds = ids;
  syncBookmarks();
}
window.addEventListener('storage', event => {
  if (event.key === savedKey || event.key === null) loadStored();
});
function savedRow(id) {
  const movie = savedMovies.get(id);
  const row = element('div', 'profile-row saved-row');
  row.dataset.id = id;
  const title = movie ? nameOf(movie) : 'Фильм ' + id;
  if (movie) {
    const b = button('profile-open', null, () => details(movie));
    b.setAttribute('aria-label', 'Подробнее о фильме «' + title + '»');
    b.title = title;
    b.append(cover(movie, true), shortName(movie, meta(movie)));
    row.append(b);
    const job = footage(movie);
    if (job) {
      const watch = element('a', 'watch-clips', 'Клипы');
      watch.href = '/feed/?job=' + encodeURIComponent(job.jobId);
      watch.prepend(icon('play'));
      watch.setAttribute('aria-label', 'Смотреть клипы «' + title + '»');
      row.append(watch);
    }
  } else {
    row.append(shortName({title}, 'Фильм недоступен в каталоге'));
  }
  const remove = button('icon', null, () => toggleBookmark(movie || {id, title}));
  remove.title = 'Убрать из списка · ' + title;
  remove.setAttribute('aria-label', remove.title);
  remove.append(icon('close'));
  row.append(remove);
  return row;
}
async function renderSaved() {
  const version = ++savedRequest;
  const list = $('savedList');
  const n = savedIds.length;
  $('savedTools').hidden = !n;
  $('savedTotal').textContent = plural(n, 'фильм', 'фильма', 'фильмов') + ' из ' + savedLimit;
  const active = document.activeElement.closest('.saved-row');
  const index = [...list.children].indexOf(active);
  try {
    if (!n) {
      const empty = element('div', 'saved-empty');
      empty.append(icon('bookmark'), element('h3', '', 'Здесь появятся ваши фильмы'),
        element('p', 'sub', 'Нажмите на закладку в углу обложки или откройте карточку фильма.'),
        button('action', 'К фильмам', () => $('saved').close()));
      list.replaceChildren(empty);
    } else {
      if (savedIds.some(id => !savedMovies.has(id))) {
        list.setAttribute('aria-busy', 'true');
        list.replaceChildren(element('p', 'sub', 'Загружаем фильмы…'));
        const {items} = await api('/api/movies/saved?ids=' + savedIds.join(','));
        if (version !== savedRequest) return;
        savedMovies = new Map(items.map(movie => [movie.id, movie]));
      }
      list.replaceChildren(...savedIds.map(savedRow));
    }
    if (index >= 0 && !$('details').open) {
      const next = list.children[Math.min(index, n - 1)]?.querySelector('.icon');
      (next || list.querySelector('button')).focus({preventScroll: true});
    }
  } catch (e) {
    if (version !== savedRequest) return;
    list.replaceChildren(element('p', 'sub', errorText(e)), button('action', 'Попробовать ещё раз', renderSaved));
  } finally {
    if (version === savedRequest) list.setAttribute('aria-busy', 'false');
  }
}
$('openSaved').onclick = () => {
  dismiss();
  loadStored();
  $('saved').showModal();
  $('saved').scrollTop = 0;
  renderSaved();
};
$('saved').addEventListener('close', () => {
  if ($('saved').open) return;
  savedRequest++;
  savedMovies.clear();
  $('savedList').replaceChildren();
});
$('clearSaved').onclick = () => $('confirmClear').showModal();
$('clearAll').onclick = () => {
  $('confirmClear').close();
  commitBookmarks([], 'Список очищен');
};
syncBookmarks();
function movement(movie) {
  const lift = movie.baseRank - movie.rank;
  if (!movie.baseRank || !movie.rank || !lift) return null;
  const arrow = element('span', lift > 0 ? 'movement' : 'movement lower', (lift > 0 ? '↑' : '↓') + count(Math.abs(lift)));
  arrow.title = 'До ранжирования — место ' + movie.baseRank + ', в подборке — ' + movie.rank;
  arrow.setAttribute('aria-label', arrow.title);
  return arrow;
}
function titleAnchor(movie) {
  if (!movie.baseRank || movie.reasonCount != null || !movie.channels?.includes('titles')) return null;
  return state.profile.find(p => p.id === movie.reasonMovieId && p.weight > 0);
}
function releaseVotes(release) {
  return count(release.votes)+' '+({one:'оценка',few:'оценки',many:'оценок'})[ru.select(release.votes)]+' на TMDB';
}
function reason(movie) {
  const anchor = state.profile.find(p => p.id === movie.reasonMovieId);
  let text = movie.reason;
  if (movie.release) {
    text = releaseVotes(movie.release);
  } else if (titleAnchor(movie)) {
    text = 'Похожее название и общая аудитория с «' + nameOf(anchor) + '».';
  } else if (anchor && movie.reasonCount > 0 && movie.baseRank) {
    const audience = plural(movie.reasonCount, 'зрителя', 'зрителей', 'зрителей');
    text = '«' + nameOf(anchor) + '» и этот фильм получили 4–5 звёзд от ' + audience + '.';
  } else if (movie.channels?.length === 1 && movie.channels[0] === 'popular' && movie.ratingsCount) {
    text = votes(movie) + ' на ' + dataset(movie);
  } else if (movie.baseRank) {
    for (const p of state.profile) text = text?.replaceAll('«' + p.title + '»', '«' + nameOf(p) + '»');
  }
  const why = element('span', 'why', text);
  const arrow = !state.q && state.profile.length>0 && state.mode==='personal' && !movie.release && movement(movie);
  if (arrow) why.prepend(arrow, ' ');
  return why;
}
function ratings(movie) {
  const row = element('div', 'ratings');
  const mark = manual(movie);
  for (const [value, text, cls, sign] of [[1, 'Нравится', 'positive', 'heart'], [-1, 'Не моё', 'negative', 'minus']]) {
    const active = mark === value;
    const b = button('rating ' + cls, null, () => rate(movie, active ? 0 : value));
    b.title = (active ? 'Отменить оценку' : text) + ' · ' + nameOf(movie);
    b.setAttribute('aria-label', b.title);
    pressed(b, active);
    b.append(icon(sign), element('span', '', text));
    row.append(b);
  }
  return row;
}
function card(movie) {
  const node = element('article', 'card');
  node.dataset.id = movie.id;
  const open = button('card-main', null, () => details(movie));
  const n = clipCount(movie);
  const source = state.q && movie.ruTitle && nameOf(movie) !== original(movie) ? original(movie) : '';
  const detailsText = [source, movie.year].filter(Boolean).join(' · ');
  open.setAttribute('aria-label', 'Подробнее о фильме «' + nameOf(movie) + '»' +
    (state.q && detailsText ? ' · ' + detailsText : '') +
    (n ? ' · ' + plural(n, 'клип', 'клипа', 'клипов') : ''));
  open.title = [nameOf(movie), source, movie.year].filter(Boolean).join(' · ');
  const picture=cover(movie);
  const caption=picture.querySelector('.label');
  caption.className='film-name';
  open.append(picture,caption);
  if(source) open.append(element('span', 'original-name', source));
  open.append(element('span', 'meta', meta(movie)), reason(movie));
  node.append(open, bookmark(movie));
  const job = footage(movie);
  if (job?.credit) node.append(attribution(job));
  node.append(ratings(movie));
  return node;
}
// One native modal is shared by a film and its related titles. Retain the
// selection and scroll position when returning from a recommendation.
const trail = [];
let currentView;
function navigate(view) {
  dismiss();
  const dialog = $('details');
  if (dialog.open && currentView) {
    currentView.scroll = dialog.scrollTop;
    currentView.focus = document.activeElement.closest('[data-id]')?.dataset.id;
    trail.push(currentView);
    if (trail.length > 20) trail.shift();
  } else trail.length = 0;
  renderView(view);
}
function details(movie, jobId, clipId) {
  navigate({movie, jobId, clipId});
}
function renderView(view) {
  stopScene();
  currentView = view;
  updateAddress();
  const dialog = $('details');
  $('backToMovie').hidden = !trail.length;
  $('detailsKind').hidden = !!trail.length;
  $('detailsKind').textContent = 'Фильм';
  dialog.classList.remove('with-scenes', 'without-scenes');
  dialog.classList.toggle('related', !!view.related);
  if (view.related) renderRelated(view);
  else renderMovie(view);
  if (!dialog.open) dialog.showModal();
  const focus = view.focus
    ? $('movie').querySelector('[data-id="' + view.focus + '"] .profile-open')
    : view.scroll != null ? $('findSimilar') : null;
  (focus || dialog.querySelector('.dialog-head button:not([hidden])')).focus({preventScroll: true});
  dialog.scrollTop = view.scroll || 0;
}
$('backToMovie').onclick = () => {
  dismiss();
  if (trail.length) renderView(trail.pop());
};
$('details').addEventListener('close', () => {
  if (rankDialog.open) rankDialog.close();
  if ($('details').open) return;
  stopScene();
  currentView = null;
  updateAddress();
  trail.length = 0;
  if (sceneHistoryDirty && !saving) refresh();
});
function stopScene() {
  const player = $('sceneVideo');
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player.load();
  }
}
window.addEventListener('pagehide', () => $('sceneVideo')?.pause());
function showClipsOnly() {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  state.official = false;
  state.onlyClips = true;
  resetSearch();
  $('onlyClips').focus({preventScroll:true});
}
function still(id) {
  const img = element('img','official-still');
  img.loading = 'lazy';
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.onerror = () => img.remove();
  img.src = thumbnail(id);
  return img;
}
function officialGallery(links, matchId) {
  const block = element('section','official-list');
  const host = platform(links);
  const heading = element('h3','', (host ? 'Сцены на ' + host : 'Сцены') + ' · ' + links.length);
  const header = element('div','official-heading');
  const info = element('p','official-why');
  const list = element('div','official-entries');
  const changed = links.length>1 && links.every(s=>Number.isInteger(s.plainRank));
  let neutral = false;
  const toggle = button('text', 'Исходный порядок', () => {
    neutral = !neutral;
    draw();
  });
  header.append(heading);
  if(changed)header.append(toggle);
  info.setAttribute('aria-live','polite');
  info.hidden = !changed;
  block.append(header, info, list);
  function draw() {
    const rows=neutral?[...links].sort((a,b)=>a.plainRank-b.plainRank):links;
    toggle.textContent=neutral?'По моим оценкам':'Исходный порядок';
    info.textContent=neutral?'Порядок из справочника.':'Учитываем названия сцен и жанры отмеченных фильмов.';
    list.replaceChildren(...rows.map((entry,i)=>{
      const {studio,title,videoId,name,caption,seconds,plainRank} = entry;
      const a = element('a','official-release');
      a.href = releaseLink(entry);
      if (matchId === videoId) {
        a.classList.add('matched');
        a.setAttribute('aria-current','true');
      }
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = title;
      const label = element('span','');
      const meta=[seconds&&sceneTime(seconds),!neutral&&plainRank>i+1&&('Было № '+plainRank),
        studio!==siteName(entry)&&studio,'Открыть на '+siteName(entry)].filter(Boolean).join(' · ');
      if(matchId===videoId)label.append(element('b','match-label','Из поиска'));
      label.append(element('strong','',name||caption||title),element('small','',meta));
      if (state.official && thumbnail(videoId)) a.append(still(videoId));
      a.append(label);
      if (!entry.related) return a;
      const row=element('div','release-row');
      const similar=element('a','related-scenes','Похожие сцены →');
      similar.href=relatedLink(videoId);
      similar.setAttribute('aria-label','Похожие сцены в других фильмах · '+(name||caption||title));
      row.append(a,similar);
      return row;
    }));
  }
  draw();
  return block;
}
function noScenes(movie, related) {
  const panel = element('div', 'missing-clips');
  const upload = element('a', 'action', 'Загрузить свой отрывок');
  upload.href = '/?upload=1&movie=' + encodeURIComponent(movie.id);
  const actions = element('div', 'missing-actions');
  actions.append(upload, button('text', 'Фильмы с клипами', showClipsOnly));
  panel.append(element('p', '', 'У этого фильма пока нет сцен.'), related, actions);
  return panel;
}
function alternativeRow(movie) {
  const row = element('div', 'alternative');
  row.dataset.id = movie.id;
  const open = button('profile-open', null, () => details(movie));
  const count = plural(movie.officialCount, 'сцена', 'сцены', 'сцен');
  open.title = nameOf(movie);
  open.setAttribute('aria-label', 'Открыть «' + nameOf(movie) + '» · ' + count);
  const subtitle = [movie.year, ...movie.genres.slice(0, 2).map(g => categories[g] || g)].filter(Boolean).join(' · ');
  open.append(cover(movie, true), shortName(movie, subtitle), element('span', 'other-count', count));
  row.append(open);
  return row;
}
async function alternatives(view, panel, restore = false) {
  if (!panel || !$('details').open || view !== currentView) return;
  const pending = Symbol();
  const dialog = $('details');
  const active = document.activeElement;
  const focusId = restore ? view.focus : panel.contains(active) && active.closest('[data-id]')?.dataset.id;
  const scroll = restore ? view.scroll : dialog.scrollTop;
  const current = () => panel.isConnected && dialog.open && currentView === view && view.pending === pending;
  view.pending = pending;
  panel.setAttribute('aria-busy', 'true');
  const heading = element('h3', '', 'Похожие фильмы со сценами');
  try {
    const {items, period, other} = await api('/api/movies/' + encodeURIComponent(view.movie.id) + '/alternatives');
    if (!current()) return;
    const explore = !items.length && period?.items?.length;
    const wider = !items.length && !explore && other?.length;
    const choices = explore ? period.items : wider ? other : items;
    panel.hidden = !choices.length;
    if (explore) heading.textContent = 'Сцены из фильмов ' + period.since + '–' + period.until + ' годов';
    if (wider) heading.textContent = 'Другие фильмы со сценами';
    panel.setAttribute('aria-label', heading.textContent);
    panel.replaceChildren(heading, ...choices.map(alternativeRow));
    if (explore || wider) {
      const link = element('a', 'period-link text', explore ? 'Все фильмы этого периода со сценами' : 'Все фильмы со сценами по ссылке');
      link.href = explore ? '/movies/?' + new URLSearchParams({official:1, since:period.since, until:period.until}) : '/movies/?official=1';
      panel.append(link);
    }
  } catch (err) {
    if (!current()) return;
    panel.hidden = false;
    panel.setAttribute('aria-label', heading.textContent);
    panel.replaceChildren(heading, element('span', '', 'Не удалось найти фильмы. '),
      button('text', 'Повторить поиск', () => alternatives(view, panel)));
  }
  panel.removeAttribute('aria-busy');
  if ((focusId && document.activeElement === active) || (active && !active.isConnected && dialog.open)) {
    const item = [...panel.querySelectorAll('[data-id]')].find(n => n.dataset.id === focusId);
    (item?.querySelector('button') || $('findSimilar')).focus({preventScroll:true});
    dialog.scrollTop = scroll || 0;
  }
}
function refreshAlternatives() {
  const panel = $('movie').querySelector('.other-scenes');
  if (panel && !document.hidden) alternatives(currentView, panel);
}
function sceneTime(seconds) {
  const ticks = Math.round(seconds * 10);
  const two = n => String(n).padStart(2, '0');
  return two(Math.floor(ticks / 600)) + ':' + two(Math.floor(ticks / 10) % 60) + (ticks % 10 ? ',' + ticks % 10 : '');
}
let sceneHistoryDirty = false;
let sceneWrites = Promise.resolve();
function recordScene({jobId, id:clipId}, type) {
  sceneHistoryDirty = true;
  sceneWrites = sceneWrites.then(() => api('/api/events', {
    method: 'POST', headers: {'Content-Type':'application/json'}, keepalive: true,
    body: JSON.stringify({jobId,clipId,type})
  })).catch(() => notify('Не удалось сохранить просмотр.'));
}
function sceneGallery(clips, view, personalized) {
  const panel = element('section', 'movie-scenes');
  panel.setAttribute('aria-label', 'Клипы фильма');
  const video = element('video');
  video.id = 'sceneVideo';
  video.playsInline = true;
  video.controls = true;
  video.preload = 'metadata';
  const error = element('p', 'sub', 'Клип недоступен. Выберите другую сцену или обновите страницу.');
  error.hidden = true;
  video.onerror = () => { if (video.hasAttribute('src')) error.hidden = false; };
  const strip = element('div', 'scene-strip');
  const info = element('div', 'scene-info');
  info.setAttribute('aria-live','polite');
  const actions = element('div', 'scene-source');
  const ranking = element('p', 'scene-ranking');
  ranking.setAttribute('aria-live', 'polite');
  let selected = -1;
  let opened = false;
  let finished = false;
  video.onplaying = () => {
    if (opened || video.paused || !panel.isConnected || !$('details').open) return;
    opened = true;
    recordScene(clips[selected], 'open');
  };
  video.onended = () => {
    if (!opened || finished || !video.ended || !Number.isFinite(video.duration) || video.duration <= 0) return;
    // A seek can also fire ended. Use the same distinct playback coverage as the feed.
    const ranges = video.played;
    let watched = 0;
    for (let i = 0; i < ranges.length; i++) watched += ranges.end(i) - ranges.start(i);
    if (watched < video.duration * .9) return;
    finished = true;
    recordScene(clips[selected], 'finish');
  };
  function choose(index, play = true) {
    const clip = clips[index];
    // Reloading the active source would discard the playhead and its played ranges.
    if (index !== selected || video.error) {
      video.pause();
      opened = finished = false;
      selected = index;
      video.poster = clip.poster;
      video.src = clip.src;
    }
    view.jobId = clip.jobId;
    view.clipId = clip.id;
    error.hidden = true;
    video.setAttribute('aria-label', clip.title);
    const time = sceneTime(clip.start+(clip.sourceStartSec||0)) + ' – ' + sceneTime(clip.end+(clip.sourceStartSec||0));
    info.replaceChildren(element('b', '', clip.title), element('span', '', time + ' · ' + (index+1) + ' из ' + clips.length));
    const seen = clip.seen ? ' · Уже смотрели' : '';
    const compared = Object.hasOwn(clip,'plainRank');
    const mode = compared && !personalized ? 'Порядок не изменился' : rankingMode(personalized);
    ranking.replaceChildren(element('b','',mode + ' · №' + (index+1) + seen));
    if (compared && personalized) {
      const earlier = clip.plainRank;
      ranking.append(earlier == null ? ' · Новая в подборке'
        : earlier === index+1 ? ' · На том же месте'
        : ' ' + (earlier > index+1 ? '↑' : '↓') + ' · без истории №' + earlier);
    }
    if (clip.rankReason) ranking.append(' · ' + clip.rankReason);
    const linksRow = links(clip, true);
    const job = state.showcase.find(j => j.jobId === clip.jobId);
    const source = clip.shared ? 'Общий доступ · ' : (clip.private || job?.private) ? 'Ваше видео · ' : '';
    linksRow.prepend(element('small', '', source + (clip.jobTitle || job?.title || 'Клип')));
    actions.replaceChildren(linksRow);
    if (clip.credit) actions.append(attribution(clip));
    prev.disabled = index === 0;
    next.disabled = index === clips.length - 1;
    [...strip.children].forEach((thumb, i) => pressed(thumb, i === index));
    if (play) {
      revealThumb(strip, strip.children[index]);
      video.play().catch(() => {}); // Native controls remain available if autoplay is restricted.
    }
  }
  const controls = element('div', 'scene-controls');
  const prev = button('icon', null, () => choose(selected-1));
  const next = button('icon', null, () => choose(selected+1));
  prev.setAttribute('aria-label', 'Предыдущая сцена');
  next.setAttribute('aria-label', 'Следующая сцена');
  prev.append(icon('left'));
  next.append(icon('right'));
  controls.append(prev, info, next);
  clips.forEach((clip, index) => {
    const b = button('scene-thumb', null, () => choose(index));
    b.title = clip.title + ' · ' + sceneTime(clip.start+(clip.sourceStartSec||0));
    b.setAttribute('aria-label', 'Место ' + (index+1) + '. Воспроизвести ' + b.title);
    const poster = imageFor(clip);
    poster.loading = 'lazy';
    b.append(poster, element('b', 'thumb-rank', index+1), element('span', '', sceneTime(clip.start+(clip.sourceStartSec||0))));
    strip.append(b);
  });
  strip.hidden = clips.length < 2;
  panel.append(video, error, controls, ranking, strip);
  if (clips.length > 1) panel.append(compareButton('compareScenes', 'Сравнить сцены', () => {
    video.pause();
    compareVideoOrder({items:clips, current:clips[selected], view, pick:index => {
      choose(index, false);
      revealThumb(strip, strip.children[index]);
      strip.children[index].focus({preventScroll:true});
    }});
  }));
  panel.append(actions);
  // Different uploads may reuse a clip ID. Restore both parts of the selection.
  const start = clips.findIndex(c => c.jobId === view.jobId && (!view.clipId || c.id === view.clipId));
  choose(Math.max(0, start), false);
  if (start > 0) queueMicrotask(() => revealThumb(strip, strip.children[start]));
  return panel;
}
async function loadScenes(view, poster, status) {
  const {movie} = view;
  status.textContent = 'Ищем клипы…';
  try {
    const mode = state.mode === 'popular' ? '?mode=popular' : '';
    const {clips,personalized,official=[]} = await api('/api/movies/' + encodeURIComponent(movie.id) + '/clips' + mode);
    if (!status.isConnected || !$('details').open) return;
    if (view.scene && !official.some(item => item.videoId === view.scene)) {
      delete view.scene;
      updateAddress();
      notify('Этой сцены в фильме нет. Показаны доступные фрагменты.');
    }
    if (official.length) {
      const block = officialGallery(official,view.scene);
      status.before(block);
      if (view.scene && view.scroll == null) requestAnimationFrame(() => {
        if (!block.isConnected || currentView !== view || !$('details').open) return;
        const link = block.querySelector('.matched');
        if (!link) return;
        link.scrollIntoView({block:'center'});
        link.focus({preventScroll:true});
      });
      if (!clips.length) {
        $('detailsKind').textContent = 'Официальные сцены';
        if (movie.onlyPublisher) {
          status.remove();
          return;
        }
        const upload = element('a','text','Загрузить свой отрывок в студию');
        upload.href = '/?upload=1&movie=' + encodeURIComponent(movie.id);
        status.replaceWith(upload);
        return;
      }
    }
    if (!clips.length) {
      const related = element('section', 'other-scenes');
      related.setAttribute('aria-label', 'Похожие фильмы со сценами');
      related.hidden = true;
      $('details').classList.add('without-scenes');
      status.replaceWith(noScenes(movie, related));
      return alternatives(view, related, true);
    }
    poster.replaceWith(sceneGallery(clips, view, personalized));
    status.remove();
    $('details').classList.add('with-scenes');
    $('detailsKind').textContent = 'Фильм · ' + plural(clips.length, 'клип', 'клипа', 'клипов');
  } catch (err) {
    if (!status.isConnected || !$('details').open) return;
    status.textContent = errorText(err) + ' ';
    status.append(button('text', 'Повторить поиск клипов', () => loadScenes(view, poster, status)));
  }
}
function renderMovie(view) {
  const {movie} = view;
  const title = element('h2', '', nameOf(movie));
  title.id = 'detailsTitle';
  const box = element('div', 'movie-details');
  const poster = cover(movie);
  const status = element('div', 'scene-status');
  status.setAttribute('role','status');
  $('movie').replaceChildren(poster, box);
  box.append(title);
  if (movie.onlyPublisher) {
    box.append(element('p','source','Публикации издателя. Этого фильма нет в подключённом каталоге MovieLens.'),status);
    loadScenes(view,poster,status);
    return;
  }
  if (movie.ruTitle) box.append(element('p', 'source', original(movie)));
  const score = movie.rating != null ? rating(movie) + ' из 5 · ' + votes(movie) : 'Нет оценок';
  const stats = movie.release
    ? [releaseVotes(movie.release), 'TMDB ID '+movie.release.tmdbId] : [dataset(movie), score, 'ID ' + movie.id];
  if (movie.ratingMovieId && movie.ratingMovieId !== movie.id) stats.push('Оценки по ID ' + movie.ratingMovieId);
  box.append(element('p', 'meta', meta(movie)), element('p', 'source', stats.join(' · ')));
  if (movie.reason && !movie.release && !movie.origin && !movie.channels?.some(c => ['search','catalog'].includes(c)) &&
    !(movie.channels?.length === 1 && movie.channels[0] === 'popular')) box.append(reason(movie));
  const lift = !state.q && state.profile.length>0 && state.mode==='personal' && !movie.release && movement(movie);
  if (lift) box.append(element('p', 'source', lift.title));
  box.append(ratings(movie));
  const tools = element('div', 'movie-tools');
  const similar = button('action', 'Похожие фильмы', () => navigate({movie, related: true}));
  similar.id = 'findSimilar';
  similar.prepend(icon('spark'));
  tools.append(bookmark(movie, true), similar);
  box.append(tools);
  box.append(status);
  loadScenes(view, poster, status);
  if (manual(movie)) box.append(element('p', 'sub', 'Чтобы снять оценку, нажмите на неё ещё раз.'));
}
function relatedRatings(movie) {
  const rate = ratings(movie);
  rate.append(bookmark(movie));
  return rate;
}
function relatedRow(movie) {
  const row = element('article', 'related-row');
  row.dataset.id = movie.id;
  const open = button('profile-open', null, () => details(movie));
  open.title = nameOf(movie);
  open.setAttribute('aria-label', 'Подробнее о фильме «' + nameOf(movie) + '»');
  const info = shortName(movie, meta(movie));
  if (footage(movie)) info.append(element('small', 'has-video', plural(clipCount(movie),'клип','клипа','клипов')));
  open.append(cover(movie, true), info);
  row.append(open, relatedRatings(movie));
  if (movie.reason) row.append(element('p', 'similar-why', movie.reason));
  return row;
}
async function renderRelated(view) {
  const box = $('movie');
  const title = element('h2', '', 'Похожие фильмы');
  title.id = 'detailsTitle';
  const list = element('div', 'related-list');
  const status = element('p', 'sub', 'Ищем похожие фильмы…');
  status.setAttribute('role', 'status');
  box.replaceChildren(title, status, list);
  try {
    if (!view.items) {
      const {items} = await api('/api/movies/similar?id=' + encodeURIComponent(view.movie.id));
      if (!list.isConnected) return;
      view.items = items;
    }
    if (currentView !== view) return;
    if (!view.items.length) {
      status.textContent = 'Пока нет похожих фильмов. Попробуйте другой фильм.';
      return;
    }
    const genresOnly = view.items.every(m => m.channels?.length === 1 && m.channels[0] === 'genre');
    const basis = genresOnly ? 'По жанрам' : 'По жанрам и оценкам зрителей';
    status.textContent = basis + ' фильма «' + nameOf(view.movie) + '».';
    list.replaceChildren(...view.items.map(relatedRow));
  } catch (e) {
    if (currentView !== view || !list.isConnected) return;
    status.textContent = errorText(e);
    list.append(button('action', 'Повторить поиск', () => renderRelated(view)));
  }
}
function shortName(movie, subtitle) {
  const text = element('span', 'name');
  text.append(element('b', '', nameOf(movie)), element('small', '', subtitle));
  return text;
}
function renderProfile() {
  $('profileCount').textContent = state.profile.length;
  $('openProfile').setAttribute('aria-label', 'Мои оценки · ' + state.profile.length);
  $('resetProfile').hidden = !state.profile.length;
  $('privacy').textContent = state.profile.length
    ? 'Учитываем до 320 фильмов за последние 7 дней в этом браузере. Ручные оценки важнее просмотров. Если поставить 321-ю оценку, самая старая удалится.'
    : 'Здесь появятся ваши оценки и фильмы, с клипами которых вы взаимодействовали. Для начала нажмите «Нравится» или «Не моё» на карточке.';
  $('profileTools').hidden = !state.profile.length;
  if ($('profile').open) renderProfileRows();
}
let profileVote = 'all';
const scrubVote = value => value.toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function renderProfileRows() {
  const terms = scrubVote($('profileQuery').value).split(' ').filter(Boolean);
  $('clearProfileQuery').hidden = !$('profileQuery').value;
  for (const control of $('profileFilters').children) pressed(control, control.dataset.vote === profileVote);
  const shown = state.profile.filter(movie => {
    const type = movie.origin !== 'manual' ? 'clips' : movie.weight > 0 ? 'liked' : 'disliked';
    if (profileVote !== 'all' && type !== profileVote) return false;
    if (!terms.length) return true;
    const haystack = scrubVote([movie.ruTitle, original(movie), movie.title, movie.year, movie.id].join(' '));
    return terms.every(term => haystack.includes(term));
  });
  $('profileMatches').textContent = 'Показано ' + shown.length + ' из ' + state.profile.length;
  if (!shown.length && state.profile.length) {
    const empty = element('div', 'profile-empty', 'Подходящих фильмов нет');
    empty.append(button('text', 'Показать все оценки', () => {
      filterProfile('all', '');
      $('profileQuery').focus();
    }));
    $('profileList').replaceChildren(empty);
    return;
  }
  $('profileList').replaceChildren(...shown.map(movie => {
    const row = element('div', 'profile-row');
    const b = button('profile-open', null, () => details(movie));
    const like = movie.weight > 0;
    const explicit = movie.origin === 'manual';
    const hint = explicit ? (like ? 'Нравится' : 'Не моё') : (like ? 'Интерес к клипам' : 'Не понравились клипы');
    const mark = element('span', like ? 'positive' : 'negative');
    mark.append(icon(explicit ? (like ? 'heart' : 'minus') : 'play'));
    b.append(cover(movie, true), shortName(movie, [hint, movie.year].filter(Boolean).join(' · ')), mark);
    row.append(b);
    if (explicit) {
      const remove = button('icon', null, () => rate(movie, 0));
      remove.setAttribute('aria-label', 'Снять оценку «' + nameOf(movie) + '»');
      remove.append(icon('close'));
      row.append(remove);
    }
    return row;
  }));
}
function filterProfile(vote, query) {
  profileVote = vote;
  if (query != null) $('profileQuery').value = query;
  renderProfileRows();
  $('profileList').scrollTop = 0;
}
$('profileQuery').oninput = () => filterProfile(profileVote);
$('clearProfileQuery').onclick = () => {
  filterProfile(profileVote, '');
  $('profileQuery').focus();
};
for (const control of $('profileFilters').children) {
  control.onclick = () => filterProfile(control.dataset.vote);
}
function openProfile() {
  dismiss();
  renderProfile();
  filterProfile('all', '');
  $('profile').showModal();
  $('profile').scrollTop = 0;
}
$('openProfile').onclick = openProfile;
$('resetProfile').onclick = () => $('confirm').showModal();
function taste() {
  const row = $('taste');
  row.hidden = Boolean(state.q) || (state.onlyClips && !state.profile.length);
  if (row.hidden) return;
  if (!state.profile.length) {
    row.replaceChildren(element('p', '', 'Что вам нравится?'));
    for (const [id, title] of starters) {
      const b = button('quick', title, () => rate({id, title}, 1));
      b.prepend(icon('heart'));
      b.setAttribute('aria-label', 'Нравится · ' + title);
      row.append(b);
    }
    return;
  }
  row.replaceChildren(element('p', '', 'Ваш выбор'));
  for (const movie of state.profile.slice(0, 5)) {
    const positive = movie.weight > 0;
    const implicit = movie.origin === 'clips';
    const b = button('open-rated ' + (positive ? 'positive' : 'negative'), null, () => details(movie));
    const label = (implicit ? 'По клипам · ' : '') + (positive ? 'Нравится' : 'Не моё') + ' · ' + nameOf(movie);
    b.title = label;
    b.setAttribute('aria-label', label);
    b.append(icon(implicit ? 'play' : positive ? 'heart' : 'minus'), element('span', '', nameOf(movie)));
    row.append(b);
  }
  if (state.profile.length > 5) row.append(button('text', 'Ещё ' + (state.profile.length - 5), openProfile));
  row.scrollLeft = 0;
}

function includePeriod(params) {
  if (!state.period) return;
  const [first, last] = state.period.split(':');
  if (first) params.set('since', first);
  if (last) params.set('until', last);
}
function showPeriod() {
  const years = $('years');
  if (![...years.options].some(item => item.value === state.period)) {
    const [first, last] = state.period.split(':');
    const label = !last ? 'С ' + first : !first ? 'По ' + last : first === last ? first : first + '–' + last;
    years.add(new Option(label, state.period));
  }
  years.value = state.period;
  $('period').querySelector('span').textContent = years.selectedOptions[0].label;
  $('period').classList.toggle('active', Boolean(state.period));
}
$('years').onchange = () => {
  state.period = $('years').value;
  showPeriod();
  hideHints();
  refresh();
};
showPeriod();

function renderGenres(available) {
  const genres = ['', ...Object.keys(categories).filter(g => available.includes(g)),
    ...available.filter(g => !categories[g])];
  const label = g => categories[g] || g || 'Все жанры';
  const row = $('genres');
  if (row.dataset.genres !== genres.join('|')) {
    row.dataset.genres = genres.join('|');
    const select = element('select');
    select.setAttribute('aria-label', 'Выбрать жанр');
    for (const g of genres) select.add(new Option(label(g), g));
    select.onchange = () => filter(select.value);
    const options = element('label', 'options');
    options.append(element('span', '', 'Ещё'), icon('down'), select);
    const buttons = genres.slice(0, 9).map(g => {
      const b = button('genre', label(g), () => filter(g));
      b.dataset.genre = g;
      return b;
    });
    row.replaceChildren(...buttons, options);
  }
  row.querySelector('select').value = state.genre;
  const update = () => {
    let active = false;
    for (const b of row.querySelectorAll('button')) {
      pressed(b, b.dataset.genre === state.genre);
      if (b.dataset.genre === state.genre && b.offsetWidth > 0) active = true;
    }
    row.querySelector('.options').classList.toggle('active', !active);
    row.querySelector('.options span').textContent = active ? 'Ещё' : label(state.genre);
  };
  update();
  window.onresize = update;
}
function diff(items) {
  const top = items.slice(0, 10);
  const added = top.filter(m => m.baseRank > top.length).length;
  const changed = top.filter(m => m.rank !== m.baseRank).length;
  if (!changed) return 'Порядок фильмов пока совпадает.';
  const group = top.length === 10 ? 'первой десятке' : 'списке';
  if (added) return 'В ' + group + ' ' + plural(added, 'новый фильм', 'новых фильма', 'новых фильмов') + '.';
  return 'В ' + group + ' те же фильмы, но в другом порядке.';
}
const channelLabels = {
  ease: 'Сходство оценок (EASE)', collaborative: 'Общая аудитория', genre: 'Близкие жанры',
  neighbors: 'Зрители с похожим вкусом', returning: 'Выбор постоянных зрителей',
  titles: 'Название и аудитория',
  history: 'По вашим оценкам',
  extended: 'Расширенный каталог',
  extension: 'Ещё по вкусу',
  focus: 'Любимый жанр',
  forecast: 'Прогноз высоких оценок',
  recent: 'Новинки в MovieLens', popular: 'Популярное', discovery: 'Новые открытия', get playable() { return state.official ? 'Официальные сцены' : 'С клипами' }
};
const channelHints = {
  ease: 'Оценки этих фильмов связаны с вашими предпочтениями по данным MovieLens.',
  collaborative: 'Зрители MovieLens ставили высокие оценки этим фильмам и фильмам, которые понравились вам.',
  genre: 'Жанры этих фильмов близки к тем, которые вы выбирали.',
  popular: 'Фильмы, которые часто оценивали зрители MovieLens.',
  discovery: 'Менее известные фильмы с хорошими оценками и близкими вам жанрами.',
  get playable() { return state.official ? 'У этих фильмов есть сцены на YouTube или Rotten Tomatoes.' : 'К этим фильмам есть доступные клипы.' },
  titles: 'Ищем похожие названия и проверяем, что оба фильма оценивали одни и те же зрители.',
  extension: 'Эти фильмы понравились зрителям с похожим вкусом и дополняют основные подборки без повторов. Учитываем размер аудитории, год выхода и оценки вернувшихся зрителей.',
  history: 'Модель сравнила вашу историю с оценками других зрителей и признаками фильмов. В этой выборке есть данные для такой оценки.',
  extended: 'Фильмы за пределами основной выборки, включая недавние релизы. Учитываем жанры, год выхода и популярность.',
  focus: 'Любимый жанр определяем, когда несколько ваших положительных отметок указывают на один и тот же жанр.',
  forecast: 'По прошлым оценкам модель предсказывает, какие фильмы вам понравятся. Балл модели — только прогноз.',
  neighbors: 'Чем больше у вас общих любимых фильмов со зрителем, тем сильнее его выбор влияет на подборку.',
  returning: 'Фильмы, которые зрители высоко оценили спустя время после начала пользования MovieLens.',
  recent: 'Фильмы с высокими оценками, вышедшие в год последней оценки в обучающей выборке MovieLens.'
};
let currentChannel;
const channelDialog = $('channelDialog');
const channelList = $('channelList');
const channelMore = $('channelMore');
const profileKey = rows => JSON.stringify(rows.map(m => [m.id, m.weight, m.origin]));
function channelRow(movie) {
  const row = element('li');
  row.value = movie.rank;
  const open = button('channel-film', null, () => details(movie));
  open.dataset.id = movie.id;
  open.setAttribute('aria-haspopup', 'dialog');
  const info = shortName(movie, meta(movie));
  if (movie.reason) info.append(reason(movie));
  open.append(element('span', 'channel-rank', '№' + count(movie.rank)), cover(movie, true), info, icon('right'));
  row.append(open);
  return row;
}
async function loadChannel(view) {
  const offset = view.movies.size;
  const status = $('channelStatus');
  channelMore.disabled = true;
  channelList.setAttribute('aria-busy', 'true');
  status.textContent = 'Загружаем фильмы…';
  try {
    const data = await catalog({channel: view.id, offset, limit: 60, signal: view.controller.signal, cardsOnly:true});
    if (currentChannel !== view || !channelDialog.open) return;
    // Ratings may change in another tab between pages. Never splice two rankings together.
    if (profileKey(data.profile) !== view.profile || JSON.stringify(data.retrieval) !== view.retrieval
        || data.total !== view.total || data.items.length !== Math.min(60, view.total - offset)
        || data.items.some((m, i) => !m.channels.includes(view.id) || !Number.isSafeInteger(m.rank)
          || m.rank <= (i ? data.items[i - 1].rank : view.lastRank) || view.movies.has(m.id))
        || new Set(data.items.map(m => m.id)).size !== data.items.length) {
      channelList.replaceChildren();
      status.textContent = 'Подборка изменилась. Обновите каталог, чтобы увидеть новые места фильмов.';
      channelMore.textContent = 'Обновить каталог';
      channelMore.hidden = false;
      channelMore.onclick = () => refresh();
      return;
    }
    channelList.append(...data.items.map(channelRow));
    for (const movie of data.items) view.movies.add(movie.id);
    view.lastRank = data.items.at(-1).rank;
    status.textContent = 'Показано ' + view.movies.size + ' из ' + view.total + ' · Номера мест в каталоге';
    channelMore.textContent = 'Показать ещё';
    channelMore.hidden = view.movies.size === view.total;
    if (offset && !$('details').open) channelList.children[offset].firstChild.focus();
  } catch (error) {
    if (currentChannel !== view || !channelDialog.open) return;
    status.textContent = errorText(error);
    channelMore.hidden = false;
    channelMore.textContent = 'Попробовать ещё раз';
  } finally {
    if (currentChannel === view) {
      channelMore.disabled = false;
      channelList.setAttribute('aria-busy', 'false');
    }
  }
}
function openChannel(id, total, retrieval) {
  if (saving || state.q || $('results').getAttribute('aria-busy') === 'true') return;
  dismiss();
  currentChannel?.controller.abort();
  const view = currentChannel = {id, total, retrieval: JSON.stringify(retrieval),
    profile: profileKey(state.profile), controller: new AbortController(), movies: new Set(), lastRank: 0};
  $('channelTitle').textContent = channelLabels[id];
  $('channelHint').textContent = channelHints[id];
  channelList.replaceChildren();
  channelMore.hidden = true;
  channelMore.onclick = () => loadChannel(view);
  channelDialog.showModal();
  channelDialog.scrollTop = channelList.scrollTop = 0;
  loadChannel(view);
}
channelDialog.addEventListener('close', () => {
  if (channelDialog.open) return;
  currentChannel?.controller.abort();
  currentChannel = null;
  channelMore.onclick = null;
  channelList.replaceChildren();
});
function renderRetrieval({retrieval, videoRanking, clipsTotal}) {
  const panel = $('retrieval');
  const channels = $('channels');
  const extension = $('extension');
  extension.hidden = true;
  extension.onclick = null;
  channels.replaceChildren();
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  panel.hidden = !!state.q || !retrieval;
  if (panel.hidden) return;
  const stages = [['catalogSize','В каталоге'], ['eligible','После фильтров'],
    ['pool','Кандидаты'], ['ranked','В начале выдачи']];
  $('steps').replaceChildren(...stages.filter(([key]) => valid(retrieval[key])).map(([key,label]) => {
    const item = element('li', '', label);
    item.prepend(element('b', '', count(retrieval[key])));
    return item;
  }));
  for (const entry of Array.isArray(retrieval.channels) ? retrieval.channels : []) {
    if (typeof entry?.id !== 'string' || !Object.hasOwn(channelLabels, entry.id) || !valid(entry.count) || !entry.count) continue;
    const {id,count:n} = entry;
    const open = () => openChannel(id, n, retrieval);
    const channel = button('channel', channelLabels[id], open);
    channel.dataset.channel = id;
    channel.setAttribute('aria-haspopup','dialog');
    channel.setAttribute('aria-controls','channelDialog');
    if (channelHints[id]) channel.title = channelHints[id];
    channel.append(element('b','',count(n)), icon('right'));
    channels.append(channel);
    if (id === 'extension' && state.mode === 'personal') {
      $('extensionTotal').textContent = count(n);
      extension.title = channelHints[id];
      extension.setAttribute('aria-label', channelLabels[id] + ' · ' + plural(n, 'фильм', 'фильма', 'фильмов'));
      extension.onclick = open;
      extension.hidden = false;
    }
  }
  if (channels.childElementCount) {
    const note = element('small','','Нажмите на источник, чтобы увидеть фильмы. Один фильм может попасть в несколько списков.');
    channels.append(note);
  }
  const stats = $('videoStats');
  stats.hidden = !videoRanking || !['sources','films','scenes','selected'].every(k => valid(videoRanking[k]));
  if (!stats.hidden) {
    const {sources,films,scenes,selected} = videoRanking;
    const linked = valid(clipsTotal) ? ' (' + clipsTotal + ' в MovieLens)' : '';
    stats.replaceChildren(element('b','','Видео · '), plural(sources,'источник','источника','источников') +
      ' · ' + plural(films,'фильм','фильма','фильмов') + linked + ' · ' + plural(scenes,'сцена','сцены','сцен') +
      '. В начале подборки — ' + plural(selected,'сцена','сцены','сцен') + '.');
  }
}
function renderSummary(data) {
  renderRetrieval(data);
  const searching = Boolean(state.q);
  const personal = state.mode === 'personal';
  $('title').textContent = searching ? 'Результаты поиска' : 'Фильмы';
  pressed($('allFilms'), !state.onlyClips && !state.official);
  $('allTotal').textContent = count(data.catalogSize);
  $('allSources').hidden = !state.official && !state.onlyClips;
  $('filmScope').hidden = !(state.period || state.genre);
  if (!$('filmScope').hidden) {
    const filters = [state.period && $('years').selectedOptions[0].label,
      state.genre && (categories[state.genre] || state.genre)].filter(Boolean);
    const reset = button('text', 'Сбросить фильтры', () => {
      state.genre = state.period = '';
      showPeriod();
      refresh();
    });
    $('filmScope').replaceChildren(filters.join(' · ') + ' · ' + plural(data.total,'фильм','фильма','фильмов'), reset);
  }
  pressed($('official'), state.official);
  $('officialTotal').textContent = count(data.officialTotal || 0);
  $('official').hidden = !data.officialTotal;
  pressed($('onlyClips'), state.onlyClips);
  const withClips = data.clipsTotal ?? new Set(state.showcase.map(j => j.sourceId).filter(Boolean)).size;
  $('clipsTotal').textContent = count(withClips);
  $('onlyClips').setAttribute('aria-label', 'В плеере · ' + plural(withClips,'фильм','фильма','фильмов') + ' MovieLens');
  $('official').setAttribute('aria-label', 'По ссылке · ' + plural(data.officialTotal || 0,'фильм','фильма','фильмов') + ' на YouTube и Rotten Tomatoes');
  const reuse = state.q.length >= 2 && /[\p{L}\p{N}]/u.test(state.q);
  const find = $('findScene');
  find.hidden = !state.official && !reuse;
  find.classList.toggle('primary', reuse && !data.total);
  $('choose-taste').hidden = searching;
  $('noTitles').textContent = searching ? 'Фильмов по запросу нет' : 'Ничего не найдено';
  find.href = '/find.html?scope=cinema' + (reuse ? '#' + new URLSearchParams({q:state.q}) : '');
  find.querySelector('span').textContent = reuse ? 'Искать в сценах' : 'Найти сцену';
  $('emptyHint').textContent = searching && !state.period && !state.genre && !state.onlyClips
    ? 'Проверьте написание названия или попробуйте поиск по описаниям сцен.'
    : state.official
    ? 'В этой выборке пока нет ссылок на сцены с официальных каналов. Поищите те же фильмы во всём каталоге.'
    : state.onlyClips ? 'По этим условиям нет фильмов с локальными клипами. Можно сохранить фильтры и поискать во всём каталоге.'
    : 'Измените запрос или сбросьте фильтры.';
  $('mode').hidden = searching;
  pressed($('personal'), personal);
  pressed($('plain'), !personal);
  $('compare').hidden = searching || !state.profile.length || !data.total;
  $('orderPreview').href = './order.html?profile=' + (state.profile.length ? 'mine' : 'animation');
  $('orderPreview').hidden = !orderEnabled || searching || state.period || state.onlyClips || state.official || !personal;
  const text = $('explain');
  text.hidden = !searching && !state.onlyClips && !state.official && data.total > 0 && personal && !state.profile.length;
  if (searching) {
    text.textContent = '«' + state.q + '» · ' + (data.total ? plural(data.total,'фильм','фильма','фильмов') : 'нет совпадений в названиях') + '. ';
    text.append(button('text', 'К рекомендациям', resetSearch));
  } else if (!data.total) {
    text.textContent = 'Нет фильмов по выбранным условиям.';
  } else if (state.official) {
    text.textContent = plural(data.total,'фильм','фильма','фильмов') + ' в подборке. Сцены откроются на сайтах издателей.';
  } else if (state.onlyClips) {
    text.textContent = 'Выберите фильм, чтобы посмотреть клипы в плеере CINATRA.';
  } else if (!personal) {
    text.textContent = 'По популярности. Уже оценённые фильмы скрыты в обоих списках.';
  } else if (!state.profile.length) {
    text.textContent = 'Оцените знакомые фильмы, чтобы настроить подборку.';
  } else {
    const genre = data.retrieval?.focusGenre;
    const focused = !state.genre && Object.hasOwn(categories, genre) && data.retrieval.channels?.some(c => c.id === 'focus' && c.count > 0);
    const matchCount = focused ? data.items.slice(0, 10).filter(m => m.genres.includes(genre)).length : 0;
    const related = data.items.find(titleAnchor);
    if (matchCount) {
      text.textContent = 'В первой десятке ' + plural(matchCount, 'фильм', 'фильма', 'фильмов') + ' в жанре «' + categories[genre] + '».';
    } else if (related) {
      const link = button('text', '«' + nameOf(related) + '»', () => details(related));
      link.style.whiteSpace = 'normal';
      link.setAttribute('aria-haspopup', 'dialog');
      text.textContent = 'По фильму «' + nameOf(titleAnchor(related)) + '» рекомендуем ';
      text.append(link, '.');
    } else {
      text.textContent = diff(data.items) + ' Стрелки показывают сдвиг после учёта предпочтений и новых релизов.';
    }
  }
  $('live').textContent = 'Показано ' + state.items.length + ' из ' + data.total + '. ' + text.textContent;
}
function updateAddress() {
  const params = new URLSearchParams();
  includePeriod(params);
  if (state.q) params.set('q', state.q);
  if (state.genre) params.set('genre', state.genre);
  if (state.official) params.set('official','1');
  else if (state.onlyClips) params.set('onlyClips', '1');
  if (state.mode !== 'personal') params.set('mode', state.mode);
  if (currentView?.movie?.id) params.set('movie', currentView.movie.id);
  if (currentView?.movie?.id && currentView.scene) params.set('scene', currentView.scene);
  history.replaceState(null, '', location.pathname + (params.size ? '?' + params : ''));
}
// A submitted phrase may name an action rather than a film. Offer only
// literal hits, separately from the movie total and the ranked film list.
let sceneMatchRequest;
async function matchDescription(token) {
  const query=state.q.trim();
  if (state.onlyClips || state.period || state.genre || query.length<3 || !/\p{L}/u.test(query)) return;
  const controller = new AbortController();
  sceneMatchRequest = controller;
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const data = await api('/api/search/directory', {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:controller.signal,
      body: JSON.stringify({query, literalOnly:true, distinct:true, limit:3})
    });
    if (controller.signal.aborted || token !== reading || state.total || !data.items?.length) return;
    const links = data.items.filter(row => row.literal && validKey(row.scene?.videoId)).map(({movieId,title,scene}) => {
      const link = element('a', 'scene-match');
      link.href = '/movies/?' + new URLSearchParams({official:1, movie:movieId, scene:scene.videoId});
      const copy = element('span');
      copy.append(element('small','',title + ' · ' + siteName(scene)),
        element('strong','',scene.name || scene.caption || scene.title));
      link.append(copy, icon('right'));
      return link;
    });
    if (!links.length) return;
    $('noTitles').textContent = 'Совпадения в сценах';
    $('emptyHint').textContent = 'Выберите результат, чтобы открыть выделенную сцену в карточке фильма.';
    $('findScene').querySelector('span').textContent = 'Искать по смыслу';
    $('sceneMatches').replaceChildren(...links);
    $('sceneMatches').hidden = false;
  } catch {
    // The optional scene index can be absent. Keep title search and filters usable.
  } finally {
    clearTimeout(timer);
    if(sceneMatchRequest===controller) sceneMatchRequest=undefined;
  }
}
async function refresh(append = false) {
  sceneMatchRequest?.abort();
  $('sceneMatches').hidden = true;
  $('sceneMatches').replaceChildren();
  if (channelDialog.open) {
    channelDialog.close();
    if (document.activeElement !== $('extension')) $('retrieval').querySelector('summary').focus({preventScroll:true});
  }
  const token = ++reading;
  const offset = append ? state.items.length : 0;
  $('loading').hidden = Boolean(state.items.length);
  $('results').setAttribute('aria-busy', 'true');
  $('more').disabled = true;
  $('error').hidden = $('empty').hidden = true;
  $('clearQuery').hidden = !$('query').value;
  try {
    await sceneWrites;
    if (token !== reading) return;
    sceneHistoryDirty = false;
    const data = await catalog({offset, cardsOnly:append});
    if (token !== reading) return;
    // Never attach a page from a different ranking or a changed media library.
    // This also protects browsers where the cross-tab channel is unavailable.
    if (append) {
      const seen = new Set(state.items.map(movie => movie.id));
      const changed = state.total !== data.total || profileKey(state.profile) !== profileKey(data.profile)
        || state.clipsTotal !== data.clipsTotal || data.items.some(m => seen.has(m.id))
        || data.items.length !== new Set(data.items.map(m => m.id)).size;
      if (changed) {
        notify('Подборка изменилась. Обновляем список с начала.');
        return refresh();
      }
    } else {
      state.clipsTotal = data.clipsTotal;
      state.showcase = data.showcase.filter(job => /^\/media\/[a-z\d_-]+\/[a-z\d_-]+\.jpg$/i.test(job.poster));
      state.videoRanking = data.videoRanking;
    }
    state.total = data.total;
    state.profile = data.profile;
    if ($('saved').open && $('savedList').getAttribute('aria-busy') === 'false' && savedMovies.size) renderSaved();
    if (append) {
      state.items.push(...data.items);
      $('results').append(...data.items.map(card));
    } else {
      state.items = data.items;
      renderShowcase();
      taste();
      renderProfile();
      renderGenres(data.genres);
      renderSummary(data);
      $('results').replaceChildren(...state.items.map(card));
    }
    if (linkedMovie && !currentView) {
      const id = linkedMovie;
      linkedMovie = null;
      let movie = state.items.find(m => m.id === id);
      if (!movie && /^[1-9]\d{0,9}$/.test(id)) {
        // A rated film or a title on a later page can still be opened directly.
        try {
          const data = await api('/api/movies/saved?ids=' + id + '&published=1');
          movie = data.items.find(m => m.id === id);
        } catch (error) {
          if (token === reading) notify(errorText(error));
        }
      }
      if (token !== reading) return;
      if (!currentView && movie) navigate({movie,scene:linkedScene});
      else if (!movie) notify('Не удалось открыть фильм. Проверьте ссылку или найдите его в каталоге.');
    }
    updateAddress();
    $('empty').hidden = state.total > 0;
    if (!append && state.q && !state.total) matchDescription(token);
    $('more').hidden = state.items.length >= state.total || !data.items.length;
    if (append) {
      $('live').textContent = 'Показано ' + state.items.length + ' из ' + state.total;
      $('results').children[offset]?.querySelector('button').focus({preventScroll: true});
    }
  } catch (e) {
    if (token !== reading) return;
    $('error').hidden = false;
    $('errorText').textContent = errorText(e);
    if (!append) {
      $('results').replaceChildren();
      $('retrieval').hidden = true;
      $('extension').hidden = true;
      $('more').hidden = true;
      state.items = [];
    }
    $('retry').onclick = () => refresh(append);
  } finally {
    if (token === reading) {
      $('loading').hidden = true;
      $('more').disabled = false;
      $('results').setAttribute('aria-busy', 'false');
    }
  }
}
function invalidateRelated() {
  for (const view of trail) if (view.related) delete view.items;
}
async function refreshRelated(view) {
  if (!view?.related || view !== currentView || !$('details').open) return;
  const row = document.activeElement.closest('.related-row');
  const index = row ? [...row.parentElement.children].indexOf(row) : -1;
  const scroll = $('details').scrollTop;
  delete view.items;
  await renderRelated(view);
  if (currentView !== view || !$('details').open) return;
  if (index >= 0) {
    const rows = $('movie').querySelectorAll('.related-row');
    const next = [...rows].find(n => n.dataset.id === row.dataset.id) || rows[Math.min(index, rows.length - 1)];
    (next?.querySelector('.profile-open') || $('backToMovie')).focus({preventScroll: true});
  }
  $('details').scrollTop = scroll;
}
async function syncProfile() {
  if (!staleProfile || document.hidden || saving || document.querySelector('dialog[open]:not(.related)')) return;
  staleProfile = false;
  invalidateRelated();
  await Promise.all([refresh(), refreshRelated(currentView)]);
}
changes?.addEventListener('message', event => {
  if (profileTag && event.data === profileTag) {
    staleProfile = true;
    picks.changed();
    refreshAlternatives();
    invalidateRelated();
    syncProfile();
  }
});
document.addEventListener('visibilitychange', syncProfile);
document.addEventListener('visibilitychange', refreshAlternatives);
document.addEventListener('close', syncProfile, true);

async function save(options, success, undo) {
  if (saving) return;
  saving = true;
  dismiss();
  hideHints();
  try {
    await api('/api/movies/signals', options);
    if (profileTag) changes?.postMessage(profileTag);
    invalidateRelated();
    const related = currentView?.related && $('details').open ? currentView : null;
    if ($('details').open && !related) $('details').close();
    if ($('comparison').open) $('comparison').close();
    if (options.method === 'DELETE') {
      $('confirm').close();
      $('profile').close();
    }
    const focus = document.activeElement;
    const cardIndex = [...$('results').children].indexOf(focus.closest('.card'));
    await refresh();
    await refreshRelated(related);
    if (document.activeElement === document.body) {
      const next = $('profile').open
        ? $('profile').querySelector('.profile-open') || $('profile').querySelector('[data-close]')
        : $('results').children[cardIndex]?.querySelector('button');
      (next || $('taste').querySelector('button') || $('query')).focus({preventScroll: true});
    }
    notify(success, undo);
  } catch (e) {
    notify(errorText(e));
  } finally {
    saving = false;
    syncProfile();
  }
}
function rate(movie, weight, reverting = false) {
  const previous = manual(movie);
  const action = reverting ? 'Действие отменено' : weight === 1 ? 'Нравится' : weight === -1 ? 'Не моё' : 'Оценка снята';
  const text = action + ' · ' + nameOf(movie) + (!reverting && weight === -1 ? ' · Скрыт из рекомендаций на 7 дней' : '');
  return save({
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({id: movie.id, weight})
  }, text, reverting ? null : () => rate(movie, previous, true));
}
$('reset').onclick = () => save({method: 'DELETE'}, 'Оценки и история клипов удалены');
$('more').onclick = () => refresh(true);
function filter(genre) {
  state.genre = genre;
  refresh();
}
function chooseMode(mode) {
  if (mode === state.mode) return;
  state.mode = mode;
  refresh();
}
$('personal').onclick = () => chooseMode('personal');
$('plain').onclick = () => chooseMode('popular');

// Compare two freshly ranked snapshots without changing the current viewing mode.
const rankDialog = $('rankComparison');
let rankRequest;
rankDialog.addEventListener('close', () => {
  if (rankDialog.open) return;
  rankRequest?.abort();
  rankRequest = null;
  $('rankRows').replaceChildren();
  $('rankRetry').onclick = null;
});

function compareVideoOrder({items, current, pick, view = null}) {
  dismiss();
  const scenes = !!view;
  const title = scenes ? 'Порядок сцен' : 'Порядок видео';
  const key = item => JSON.stringify(scenes ? [item.jobId, item.id] : [item.jobId]);
  const active = new Map(items.map((item, index) => [key(item), index]));
  const summary = $('rankSummary'), rows = $('rankRows'), retry = $('rankRetry');
  $('rankTitle').textContent = title;
  $('rankKind').textContent = scenes ? nameOf(view.movie) : 'Коллекция с клипами';
  $('rankEntry').textContent = scenes ? 'Сцена' : 'Видео';
  $('rankLabels').hidden = retry.hidden = true;
  rows.replaceChildren();
  if (!rankDialog.open) rankDialog.showModal();
  rankDialog.scrollTop = 0;

  async function load(mode, signal) {
    if (scenes) {
      const suffix = mode === 'popular' ? '?mode=popular' : '';
      const {clips, compared, personalized} = await api('/api/movies/' + encodeURIComponent(view.movie.id)
        + '/clips' + suffix, {signal});
      return {list: clips, personalized: compared || personalized};
    }
    const data = await catalog({mode, q:'', genre:'', limit:1, signal});
    return {list:shelf(data.showcase), personalized:data.videoRanking?.personalized};
  }

  async function compare() {
    rankRequest?.abort();
    const request = rankRequest = new AbortController();
    const valid = () => request === rankRequest && rankDialog.open && (!scenes || $('details').open);
    retry.hidden = true;
    summary.textContent = 'Сравниваем позиции…';
    rows.setAttribute('aria-busy','true');
    try {
      if (scenes) await sceneWrites;
      if (!valid()) return;
      const [personal, plain] = await Promise.all(['personal','popular'].map(mode => load(mode, request.signal)));
      if (!valid()) return;
      const positions = list => {
        const result = new Map();
        for (const [i,item] of list.entries()) {
          const id = key(item);
          // Several uploads of the same movie share a shelf rank. The gallery ranks clips separately.
          const rank = scenes ? i + 1 : item.sourceRank;
          if (!active.has(id) || result.has(id) || !Number.isSafeInteger(rank) || rank < 1)
            throw new Error('Состав подборки изменился. Обновите страницу.');
          result.set(id, rank);
        }
        if (result.size !== items.length) throw new Error('Состав подборки изменился. Обновите страницу.');
        return result;
      };
      let before = positions(plain.list), after = positions(personal.list);
      const shown = positions(items);
      const showPlain = state.mode === 'popular';
      const latest = showPlain ? before : after;
      const changedSinceOpen = [...shown].some(([id, rank]) => latest.get(id) !== rank);
      // A play or an edit in another tab may change the fresh response. Keep the
      // visible order for this mode, so clicking a row still selects its stated rank.
      if (showPlain) before = shown;
      else after = shown;
      const order = !showPlain && changedSinceOpen ? items : personal.list;
      let changed = 0;
      const fragment = document.createDocumentFragment();
      for (const item of order) {
        const id = key(item), index = active.get(id);
        const rank = after.get(id), baseRank = before.get(id);
        if (rank !== baseRank) changed++;
        const row = button('rank-row', null, () => {
          if (!valid()) return;
          rankDialog.close();
          pick(index);
        });
        row.dataset.job = item.jobId;
        if (scenes) row.dataset.clip = item.id;
        row.dataset.personal = rank;
        row.dataset.plain = baseRank;
        if (id === key(current)) row.setAttribute('aria-current','true');
        const identity = element('span', 'rank-name');
        const poster = imageFor(item);
        poster.loading = 'lazy';
        const copy = element('span', 'rank-copy');
        copy.append(element('strong','',item.title));
        const note = scenes
          ? sceneTime(item.start+(item.sourceStartSec||0)) + ' – ' + sceneTime(item.end+(item.sourceStartSec||0)) + (item.seen ? ' · Просмотрено' : '')
          : plural(item.count,'сцена','сцены','сцен') + (item.shared ? ' · Общий доступ' : '');
        copy.append(element('small','',note));
        identity.append(poster, copy);
        const shift = movement({rank,baseRank}) || element('span','rank-even','—');
        row.append(identity,element('b','rank-mine',rank),element('span','rank-before',baseRank),shift);
        row.setAttribute('aria-label', item.title + '. ' + note + '. Для меня — место ' + rank
          + ', без истории — ' + baseRank + '. ' + (scenes ? 'Выбрать сцену' : 'Показать видео'));
        fragment.append(row);
      }
      summary.textContent = changed
        ? 'Изменили позицию ' + changed + ' из ' + items.length
          + (scenes ? ' сцен. Нажмите на сцену, чтобы выбрать её.' : ' видео. Нажмите на строку, чтобы открыть видео на полке.')
        : personal.personalized
          ? 'Оба порядка совпадают. Оценки и просмотры не изменили позиции.'
          : 'Оба порядка совпадают. Оцените фильм или посмотрите клип, чтобы настроить рекомендации.';
      if (changedSinceOpen) summary.append(' В текущем режиме показаны места при открытии. Чтобы учесть новые действия, обновите страницу.');
      $('rankLabels').hidden = false;
      rows.replaceChildren(fragment);
    } catch (e) {
      if (!valid()) return;
      request.abort();
      summary.textContent = errorText(e);
      retry.hidden = false;
    } finally {
      if (valid()) rows.setAttribute('aria-busy','false');
    }
  }
  retry.onclick = compare;
  compare();
}

function compareButton(id, label, open) {
  const trigger = button('compare-video',label,open);
  trigger.id = id;
  trigger.setAttribute('aria-haspopup','dialog');
  trigger.prepend(icon('spark'));
  return trigger;
}

function comparisonList(title, movies, personal) {
  const group = element('section');
  group.append(element('h3', '', title));
  for (const movie of movies) {
    const line = button('line', null, () => details(movie));
    line.append(element('span', 'num', movie.rank), element('span', 'line-title', nameOf(movie)));
    const arrow = personal && movement(movie);
    if (arrow) line.append(arrow);
    if (personal && movie.baseRank > movies.length) line.classList.add('new');
    group.append(line);
  }
  return group;
}
$('compare').onclick = async () => {
  dismiss();
  const token = ++compareRequest;
  $('difference').textContent = 'Собираем оба списка…';
  $('sides').replaceChildren();
  $('comparison').showModal();
  try {
    const [personal, popular] = await Promise.all(['personal', 'popular'].map(mode => catalog({mode, limit: 10, cardsOnly:true})));
    if (token !== compareRequest) return;
    $('difference').textContent = diff(personal.items) + ' Цветом отмечены новые фильмы. Стрелки показывают, на сколько мест переместился фильм с учётом ваших предпочтений.';
    $('sides').replaceChildren(comparisonList('Для меня', personal.items, true), comparisonList('Без истории', popular.items, false));
  } catch (e) {
    if (token === compareRequest) $('difference').textContent = errorText(e);
  }
};

// Keep focus in the search input while navigating its autocomplete list.
let suggestionTimer, hintRequest = 0, currentHint = -1, hints = [];
const query = $('query');
const suggestions = $('suggestions');
query.value = state.q;
function hideHints() {
  hintRequest++;
  clearTimeout(suggestionTimer);
  hints = [];
  currentHint = -1;
  suggestions.hidden = true;
  query.setAttribute('aria-expanded', 'false');
  query.removeAttribute('aria-activedescendant');
}
function chooseHint(movie) {
  hideHints();
  query.value = state.q;
  $('clearQuery').hidden = !state.q;
  details(movie);
}
function suggest() {
  hideHints();
  const q = query.value.trim();
  $('clearQuery').hidden = !query.value;
  if (!q) {
    if (state.q) search('');
    return;
  }
  const token = hintRequest;
  suggestionTimer = setTimeout(async () => {
    try {
      const data = await catalog({q, genre: '', limit: 6, cardsOnly:true});
      if (token !== hintRequest) return;
      hints = data.items;
      suggestions.replaceChildren(...hints.map((movie,i) => {
        const row = element('div');
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.id = 'hint-' + i;
        const extra = [movie.ruTitle && original(movie), movie.year].filter(Boolean).join(' · ');
        row.append(cover(movie, true), shortName(movie, extra || meta(movie)));
        row.onclick = () => chooseHint(movie);
        return row;
      }));
      if (!hints.length) suggestions.append(element('p', 'no-match', 'Нет совпадений. Попробуйте оригинальное название.'));
      suggestions.hidden = false;
      query.setAttribute('aria-expanded', 'true');
    } catch {
      if (token === hintRequest) hideHints();
    }
  }, 180);
}
function search(q) {
  hideHints();
  query.value = state.q = q;
  state.genre = '';
  refresh();
  window.scrollTo(0, 0);
}
function resetSearch() {
  search('');
}
query.oninput = suggest;
query.onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && !suggestions.hidden) {
    event.preventDefault();
    hideHints();
    return;
  }
  if (!['ArrowDown','ArrowUp'].includes(event.key)) return;
  if (!hints.length) {
    if (query.value) suggest();
    return;
  }
  event.preventDefault();
  const move = event.key === 'ArrowDown' ? 1 : -1;
  currentHint = currentHint < 0 ? (move === 1 ? 0 : hints.length - 1) : (currentHint + move + hints.length) % hints.length;
  [...suggestions.children].forEach((child, i) => child.setAttribute('aria-selected', String(i === currentHint)));
  const option = suggestions.children[currentHint];
  query.setAttribute('aria-activedescendant', option.id);
  option.scrollIntoView({block: 'nearest'});
};
document.addEventListener('pointerdown', e => {
  if (!e.target.closest('.search')) hideHints();
});
document.addEventListener('focusin', e => {
  if (!e.target.closest('.search')) hideHints();
});
$('searchForm').onsubmit = event => {
  event.preventDefault();
  if (hints[currentHint]) chooseHint(hints[currentHint]);
  else search(query.value.trim());
};
$('clearQuery').onclick = () => {
  resetSearch();
  query.focus();
};
$('allSources').onclick = $('allFilms').onclick = () => {
  if (!state.official && !state.onlyClips) return;
  state.official = state.onlyClips = false;
  hideHints();
  refresh();
  $('allFilms').focus({preventScroll: true});
};
$('official').onclick = () => {
  state.official = !state.official;
  state.onlyClips = false;
  hideHints();
  refresh();
};
$('onlyClips').onclick = () => {
  state.official = false;
  state.onlyClips = !state.onlyClips;
  hideHints();
  refresh();
};
$('resetSearch').onclick = () => {
  state.period = '';
  showPeriod();
  state.official = false;
  state.onlyClips = false;
  resetSearch();
};
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    loadStored();
    invalidateRelated();
    refresh();
    refreshRelated(currentView);
    refreshAlternatives();
  }
});
const picks = tastePicker(api, async count => {
  staleProfile = false;
  if (profileTag) changes?.postMessage(profileTag);
  invalidateRelated();
  await refresh();
  notify(count ? 'Сохранили оценки на неделю' : 'Оценки уже в профиле');
}, 'Сохранить оценки');
$('choose-taste').onclick = () => {
  if (saving || document.querySelector('dialog[open]')) return;
  hideHints();
  $('taste-dialog').showModal();
  picks.open();
};
$('close-taste').onclick = () => $('taste-dialog').close();

let orderEnabled = false;
refresh().then(async () => {
  if (initial.get('taste') === '1' && !initial.has('movie')) $('choose-taste').click();
  try {
    const health = await api('/api/health');
    orderEnabled = health.orderPreview === true;
    $('orderPreview').hidden = !orderEnabled || Boolean(state.q || state.period) || state.onlyClips || state.official || state.mode !== 'personal';
  } catch { /* The optional comparison must never block browsing. */ }
});
