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
const categories = {
  Drama: 'Драма', Comedy: 'Комедия', 'Sci-Fi': 'Фантастика', Thriller: 'Триллер', Action: 'Боевик',
  Animation: 'Анимация', Adventure: 'Приключения', Romance: 'Мелодрама', Crime: 'Криминал',
  Fantasy: 'Фэнтези', Documentary: 'Документальный', Children: 'Детский', Horror: 'Ужасы',
  Musical: 'Мюзикл', Mystery: 'Детектив', War: 'Военный', 'Film-Noir': 'Нуар', Western: 'Вестерн',
  IMAX: 'IMAX', '(no genres listed)': 'Без жанра'
};
const starters = [
  ['2571', 'Матрица'], ['4306', 'Шрек'], ['1721', 'Титаник'], ['109487', 'Интерстеллар'],
  ['296', 'Криминальное чтиво'], ['356', 'Форрест Гамп']
];
const original = movie => movie.title.replace(/^(.+), (The|An|A)$/, '$2 $1');
const nameOf = movie => movie.ruTitle || original(movie);
const meta = movie => [movie.year, ...movie.genres.map(g => categories[g] || g)].filter(Boolean).join(' · ');
const rating = movie => movie.rating?.toLocaleString('ru-RU', {minimumFractionDigits: 1, maximumFractionDigits: 2});
const initial = new URLSearchParams(location.search);
const state = {
  q: (initial.get('q') || '').slice(0, 90), genre: initial.get('genre') || '',
  mode: initial.get('mode') === 'popular' ? 'popular' : 'personal',
  profile: [], showcase: [], items: [], total: 0
};
let spotlight, reading = 0, saving = false, toastTimer, compareRequest = 0;
const manual = movie => state.profile.find(p => p.id === movie.id && p.origin === 'manual')?.weight || 0;
const footage = movie => state.showcase.find(job => String(job.sourceId) === movie.id);

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Не удалось получить ответ. Попробуйте ещё раз.');
  return data;
}
async function catalog({ q = state.q, genre = state.genre, mode = state.mode, limit = 24, offset = 0 } = {}) {
  const params = new URLSearchParams({q, genre, mode, limit, offset});
  const data = await api('/api/movies?' + params);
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
  const top = ['confirm', 'details', 'comparison', 'profile'].map($).find(d => d.open);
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
  img.src = job.poster;
  img.onerror = () => img.hidden = true;
  return img;
}
function links(job) {
  const row = element('div', 'actions');
  const watch = element('a', 'action primary', 'Смотреть клипы');
  const studio = element('a', 'action', 'В студию');
  watch.prepend(icon('play'));
  studio.prepend(icon('film'));
  const query = '?job=' + encodeURIComponent(job.jobId);
  watch.href = '/feed/' + query;
  studio.href = '/' + query;
  row.append(watch, studio);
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
function chooseSpotlight(job) {
  spotlight = job.jobId;
  const copy = element('div', 'hero-copy');
  const category = element('span', 'overline', 'Коллекция с клипами · ' + plural(job.count, 'сцена', 'сцены', 'сцен'));
  category.prepend(icon('film'));
  const title = element('h2');
  if (job.sourceId) {
    const info = button('spotlight-title', job.title, async () => {
      info.disabled = true;
      try {
        const data = await catalog({q: job.sourceId, genre: '', limit: 1});
        if (!info.isConnected) return;
        const movie = data.items.find(m => m.id === job.sourceId);
        if (movie) details(movie);
        else notify('Для этого фильма нет данных MovieLens.');
      } catch (e) {
        notify(errorText(e));
      } finally {
        info.disabled = false;
      }
    });
    info.setAttribute('aria-label', 'О фильме «' + job.title + '»');
    info.setAttribute('aria-haspopup', 'dialog');
    info.title = 'О фильме и оценки MovieLens';
    info.append(icon('info'));
    title.append(info);
  } else {
    title.textContent = job.title;
  }
  copy.append(category, title, links(job));
  if (job.credit) copy.append(attribution(job));
  $('showcase').replaceChildren(imageFor(job), copy);
  for (const b of $('previews').children) pressed(b, b.dataset.job === spotlight);
}
function renderShowcase() {
  const jobs = state.q ? state.showcase.filter(job => state.items.some(m => m.id === job.sourceId)) : state.showcase;
  $('feature').hidden = !jobs.length;
  if ($('feature').hidden) return;
  $('previews').hidden = jobs.length <= 1;
  $('previews').replaceChildren(...jobs.map(job => {
    const b = button('', null, () => chooseSpotlight(job));
    b.dataset.job = job.jobId;
    b.setAttribute('aria-label', 'Показать «' + job.title + '»');
    b.title = job.title;
    b.append(imageFor(job));
    return b;
  }));
  chooseSpotlight(jobs.find(job => job.jobId === spotlight) || jobs[0]);
}

// Each movie keeps its own motif across recommendations, history and search.
const palettes = [
  ['#723835', '#ce6042', '#ffdf9b', '#301328'], ['#10364d', '#30789b', '#bddce7', '#0e1d33'],
  ['#2b2153', '#745498', '#f5cdd9', '#160f36'], ['#522732', '#b63d48', '#fda882', '#220e22'],
  ['#133e39', '#448d76', '#e6f3b4', '#0d2524'], ['#654416', '#c5913b', '#ffe5a5', '#2c1417'],
  ['#343d56', '#717b94', '#f5eada', '#131827'], ['#6c3752', '#be617c', '#ffe5b9', '#2d1528'],
  ['#2c3844', '#7a858f', '#e5ecdf', '#091623'], ['#24404e', '#53747a', '#f1b482', '#111e2f']
];
const patterns = ['sunset', 'cosmos', 'noir', 'cinema', 'arch', 'scape', 'eclipse', 'blade'];
const featuredCovers = {
  318: ['arch', 9], 356: ['sunset', 0], 296: ['blade', 3], 2571: ['noir', 4],
  260: ['cosmos', 2], 593: ['eclipse', 5], 2959: ['cinema', 7], 527: ['scape', 8]
};
function cover(movie, small = false) {
  const node = element('span', small ? 'mini' : 'poster');
  const job = footage(movie);
  const seed = Math.imul(Number(movie.id), 2654435761) >>> 0;
  if (job) {
    node.append(imageFor(job));
  } else {
    const [pattern, palette] = featuredCovers[movie.id] || [patterns[(seed >>> 12) % patterns.length], (seed >>> 16) % palettes.length];
    const art = symbol('art-' + pattern);
    art.setAttribute('viewBox', '0 0 240 190');
    art.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    art.classList.add('art');
    const colors = palettes[palette];
    ['--base', '--mid', '--glow', '--ink'].forEach((key, i) => node.style.setProperty(key, colors[i]));
    node.append(art);
  }
  if (small) return node;
  const title = nameOf(movie);
  const label = element('span', 'label', title);
  if (seed % 3 === 1) label.classList.add('serif');
  if (title.length > 22) label.classList.add('long');
  const badges = element('span', 'badges');
  if (movie.rating != null) {
    const score = element('b', '', rating(movie));
    score.prepend(icon('star'));
    score.title = 'MovieLens · ' + rating(movie) + ' из 5';
    badges.append(score);
  }
  if (job) {
    const clips = element('b', 'has-clips', 'Клипы');
    clips.prepend(icon('play'));
    badges.append(clips);
  }
  node.append(label, badges);
  return node;
}
function movement(movie) {
  const lift = movie.baseRank - movie.rank;
  if (!movie.baseRank || !movie.rank || !lift) return null;
  const arrow = element('span', lift > 0 ? 'movement' : 'movement lower', (lift > 0 ? '↑' : '↓') + count(Math.abs(lift)));
  arrow.title = 'Без истории — место ' + movie.baseRank + ', для меня — ' + movie.rank;
  arrow.setAttribute('aria-label', arrow.title);
  return arrow;
}
function reason(movie) {
  const anchor = state.profile.find(p => p.id === movie.reasonMovieId);
  let text = movie.reason;
  if (anchor && movie.reasonCount > 0) {
    const audience = plural(movie.reasonCount, 'зрителя', 'зрителей', 'зрителей');
    text = '«' + nameOf(anchor) + '» и этот фильм получили 4–5 звёзд от ' + audience + '.';
  } else if (movie.channels?.length === 1 && movie.channels[0] === 'popular' && movie.ratingsCount) {
    text = plural(movie.ratingsCount, 'оценка', 'оценки', 'оценок') + ' на MovieLens';
  } else {
    for (const p of state.profile) text = text?.replaceAll('«' + p.title + '»', '«' + nameOf(p) + '»');
  }
  const why = element('span', 'why', text);
  const arrow = !state.q && movement(movie);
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
  open.setAttribute('aria-label', 'Подробнее о фильме «' + nameOf(movie) + '»');
  open.title = nameOf(movie);
  open.append(cover(movie), element('span', 'meta', meta(movie)), reason(movie));
  node.append(open);
  const job = footage(movie);
  if (job?.credit) node.append(attribution(job));
  node.append(ratings(movie));
  return node;
}
function details(movie) {
  dismiss();
  const title = element('h2', '', nameOf(movie));
  title.id = 'detailsTitle';
  const box = $('movie');
  box.replaceChildren(cover(movie), title);
  if (movie.ruTitle) box.append(element('p', 'source', original(movie)));
  const score = movie.rating != null ? rating(movie) + ' из 5 · ' + plural(movie.ratingsCount, 'оценка', 'оценки', 'оценок') : 'Нет оценок';
  box.append(element('p', 'meta', meta(movie)), element('p', 'source', 'MovieLens · ' + score + ' · ID ' + movie.id));
  if (movie.reason && !movie.origin && !movie.channels?.includes('search')) box.append(reason(movie));
  const lift = !state.q && movement(movie);
  if (lift) box.append(element('p', 'source', lift.title));
  const job = footage(movie);
  if (job) box.append(links(job));
  if (job?.credit) box.append(attribution(job));
  box.append(ratings(movie));
  if (manual(movie)) box.append(element('p', 'sub', 'Чтобы снять оценку, нажмите на неё ещё раз.'));
  $('details').showModal();
  $('details').scrollTop = 0;
}
function shortName(movie, subtitle) {
  const text = element('span', 'name');
  text.append(element('b', '', nameOf(movie)), element('small', '', subtitle));
  return text;
}
function renderProfile() {
  $('profileCount').textContent = state.profile.length;
  $('resetProfile').hidden = !state.profile.length;
  $('privacy').textContent = state.profile.length
    ? 'Учитываем ваши оценки и действия с клипами за последние 7 дней. Оценка фильма важнее просмотров. Данные привязаны к этому браузеру.'
    : 'Здесь появятся ваши оценки и фильмы, с клипами которых вы взаимодействовали. Для начала нажмите «Нравится» или «Не моё» на карточке.';
  $('profileList').replaceChildren(...state.profile.map(movie => {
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
function openProfile() {
  dismiss();
  renderProfile();
  $('profile').showModal();
}
$('openProfile').onclick = openProfile;
$('resetProfile').onclick = () => $('confirm').showModal();
function taste() {
  const row = $('taste');
  row.hidden = Boolean(state.q);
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
function renderSummary(data) {
  const searching = Boolean(state.q);
  const personal = state.mode === 'personal';
  $('title').textContent = searching ? 'Результаты поиска' : 'Что посмотреть';
  $('mode').hidden = searching;
  pressed($('personal'), personal);
  pressed($('plain'), !personal);
  $('compare').hidden = searching || !state.profile.length || !data.total;
  const text = $('explain');
  if (searching) {
    text.textContent = '«' + state.q + '» · Найдено ' + count(data.total) + '. ';
    text.append(button('text', 'К рекомендациям', resetSearch));
  } else if (!personal) {
    text.textContent = 'По оценкам зрителей MovieLens. Уже оценённые фильмы скрыты в обоих списках.';
  } else if (!state.profile.length) {
    text.textContent = 'Начнём с популярных фильмов MovieLens. Подборка изменится после первой оценки.';
  } else if (!data.total) {
    text.textContent = 'Для этого жанра пока нет рекомендаций.';
  } else {
    text.textContent = diff(data.items) + ' Стрелки показывают сдвиг относительно списка без истории.';
  }
  $('live').textContent = 'Показано ' + state.items.length + ' из ' + data.total + '. ' + text.textContent;
}
function updateAddress() {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.genre) params.set('genre', state.genre);
  if (state.mode !== 'personal') params.set('mode', state.mode);
  history.replaceState(null, '', location.pathname + (params.size ? '?' + params : ''));
}
async function refresh(append = false) {
  const token = ++reading;
  const offset = append ? state.items.length : 0;
  $('loading').hidden = Boolean(state.items.length);
  $('results').setAttribute('aria-busy', 'true');
  $('more').disabled = true;
  $('error').hidden = $('empty').hidden = true;
  $('clearQuery').hidden = !$('query').value;
  try {
    const data = await catalog({offset});
    if (token !== reading) return;
    state.total = data.total;
    state.profile = data.profile;
    state.showcase = data.showcase.filter(job => /^\/media\/[a-z\d_-]+\/[a-z\d_-]+\.jpg$/i.test(job.poster))
      .sort((a,b) => Number(!a.sourceId) - Number(!b.sourceId));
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
    updateAddress();
    $('empty').hidden = state.total > 0;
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
async function save(options, success, undo) {
  if (saving) return;
  saving = true;
  dismiss();
  hideHints();
  try {
    await api('/api/movies/signals', options);
    if ($('details').open) $('details').close();
    if ($('comparison').open) $('comparison').close();
    if (options.method === 'DELETE') {
      $('confirm').close();
      $('profile').close();
    }
    const focus = document.activeElement;
    const cardIndex = [...$('results').children].indexOf(focus.closest('.card'));
    await refresh();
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
  }
}
function rate(movie, weight, reverting = false) {
  const previous = manual(movie);
  const action = reverting ? 'Действие отменено' : weight === 1 ? 'Нравится' : weight === -1 ? 'Не моё' : 'Оценка снята';
  const text = action + ' · ' + nameOf(movie);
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
    const [personal, popular] = await Promise.all(['personal', 'popular'].map(mode => catalog({mode, limit: 10})));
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
      const data = await catalog({q, genre: '', limit: 6});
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
$('resetSearch').onclick = resetSearch;
window.addEventListener('pageshow', event => {
  if (event.persisted) refresh();
});
refresh();
