'use strict';

const $ = id => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const explanations = {
  animation: 'Пример с мультфильмами. Возраст истории условный, до 6 дней. Ваши оценки не меняются.',
  thriller: 'Пример с триллерами. Возраст истории условный, до 6 дней. Ваши оценки не меняются.',
  mine: 'Учитываем только ваши оценки фильмов «Нравится» и «Не моё» за последние 7 дней. Просмотры и оценки клипов не влияют на сравнение.'
};
const fallback = {
  arrivals: 'При резком притоке зрителей для профилей моложе недели сохраняем исходный порядок.',
  unknown: 'У некоторых фильмов пока нет статистики для новой модели. Сохранили исходный порядок.',
  'no-times': 'Даты оценок недоступны. Сохранили исходный порядок.',
  implicit: 'Для сравнения нужны оценки самих фильмов. Пока показываем исходный порядок.'
};
const categories = {
  Drama: 'Драма', Comedy: 'Комедия', 'Sci-Fi': 'Фантастика', Thriller: 'Триллер', Action: 'Боевик',
  Animation: 'Анимация', Adventure: 'Приключения', Romance: 'Мелодрама', Crime: 'Криминал',
  Fantasy: 'Фэнтези', Documentary: 'Документальный', Children: 'Детский', Horror: 'Ужасы',
  Musical: 'Мюзикл', Mystery: 'Детектив', War: 'Военный', 'Film-Noir': 'Нуар', Western: 'Вестерн',
  IMAX: 'IMAX', '(no genres listed)': 'Без жанра'
};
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

let request;
let profile;
let comparison;
let onlySwaps = false;

function span(cls, text) {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
}

function cover(id) {
  // Use the catalog's own geometry and seed so each film retains its cover in both lists.
  const seed = Math.imul(Number(id), 2654435761) >>> 0;
  const [shape, palette] = featuredCovers[id] ||
    [patterns[(seed >>> 12) % patterns.length], (seed >>> 16) % palettes.length];
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 240 190');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('art');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', '#art-' + shape);
  svg.append(use);
  ['--base', '--mid', '--glow', '--ink'].forEach((key, i) => svg.style.setProperty(key, palettes[palette][i]));
  return svg;
}

function prepare(data) {
  const previous = new Map(data.baseline.map(({movie}) => [String(movie.id), movie.rank]));
  const next = new Map(data.ranked.map(({movie, rank}) => [String(movie.id), rank]));
  const learned = data.policy === 'learned';
  function row({movie, rank}, old) {
    const id = String(movie.id);
    const from = movie.rank;
    const to = next.get(id);
    const status = !learned ? 'initial' : !to ? 'exit' : !previous.has(id) ? 'entry'
      : from === to ? 'same' : to < from ? 'up' : 'down';
    return {movie, id, from, to, position: old ? from : rank, status};
  }
  const before = data.baseline.map(item => row(item, true));
  const after = data.ranked.map(item => row(item, false));
  const count = (rows, status) => rows.filter(item => item.status === status).length;
  return {
    before, after, learned, entered: count(after, 'entry'), left: count(before, 'exit'),
    moved: count(after, 'up') + count(after, 'down')
  };
}

function highlight(id) {
  for (const node of $('lanes').querySelectorAll('[data-film]')) {
    node.classList.toggle('active', node.dataset.film === id);
  }
}

function card({movie, id, position, from, to, status}) {
  const li = document.createElement('li');
  li.value = position;
  const link = document.createElement('a');
  link.href = '/movies/?movie=' + encodeURIComponent(id);
  link.className = 'movie ' + status;
  link.dataset.film = id;
  const name = movie.ruTitle || movie.title.replace(/^(.+), (The|A|An)$/, '$2 $1');
  const meta = [movie.year, ...movie.genres.map(g => categories[g] || g)].filter(Boolean).join(' · ');
  const label = span('label', '');
  const title = document.createElement('strong');
  title.textContent = name;
  const detail = document.createElement('small');
  detail.textContent = meta;
  label.append(title, detail);
  link.title = name + (meta ? ' · ' + meta : '');
  link.append(span('place', position), cover(id), label);
  let description = 'Место ' + from;
  if (status !== 'initial') {
    const change = span('change', from + ' → ' + (to || 'вне 10'));
    const note = document.createElement('small');
    if (status === 'entry') note.textContent = 'Вошёл';
    if (status === 'exit') note.textContent = 'Выбыл';
    if (status === 'same') note.textContent = 'На месте';
    if (note.textContent) change.append(note);
    link.append(change);
    description = 'Было место ' + from + '. ' +
      (status === 'exit' ? 'Выбыл из десятки.' : 'Стало место ' + to + (status === 'entry' ? '. Вошёл в десятку.' : '.'));
  }
  link.setAttribute('aria-label', link.title + '. ' + description + ' Открыть фильм.');
  link.addEventListener('pointerenter', () => highlight(id));
  link.addEventListener('pointerleave', () => highlight(document.activeElement?.dataset?.film));
  link.addEventListener('focus', () => highlight(id));
  link.addEventListener('blur', () => highlight(null));
  li.append(link);
  return li;
}

function connect(rows) {
  const svg = $('paths');
  svg.replaceChildren();
  if (onlySwaps || !rows.length) return;
  svg.setAttribute('viewBox', '0 0 100 ' + (rows.length * 100));
  for (const {id, from, to, status} of rows) {
    if (status === 'entry') continue;
    const a = from * 100 - 50;
    const b = to * 100 - 50;
    const curve = document.createElementNS(NS, 'path');
    curve.setAttribute('d', 'M0 ' + a + ' C44 ' + a + ' 56 ' + b + ' 100 ' + b);
    curve.classList.add(status);
    curve.dataset.film = id;
    svg.append(curve);
  }
}

function renderLists() {
  const c = comparison;
  const visible = row => !onlySwaps || row.status === 'entry' || row.status === 'exit';
  $('before').replaceChildren(...c.before.filter(visible).map(card));
  $('after').replaceChildren(...(c.learned ? c.after.filter(visible).map(card) : []));
  $('swaps').setAttribute('aria-pressed', String(onlySwaps));
  $('lostCount').textContent = c.learned ? 'Выбыли · ' + c.left : '';
  $('newCount').textContent = 'Вошли · ' + c.entered;
  connect(c.learned ? c.after : []);
  $('notice').textContent = c.learned
    ? (onlySwaps ? 'Только замены. ' : 'Сравнение загружено. ') + 'Вошли в десятку — ' + c.entered + '. Выбыли — ' + c.left + '.'
    : $('reason').textContent;
}

function display(data) {
  comparison = prepare(data);
  const c = comparison;
  $('results').classList.toggle('fallback', !c.learned);
  $('signals').textContent = data.signals.toLocaleString('ru-RU');
  $('pool').textContent = data.pool.toLocaleString('ru-RU');
  $('entered').textContent = c.entered;
  $('moved').textContent = c.moved;
  $('swaps').hidden = !c.entered && !c.left;
  $('reason').textContent = c.learned
    ? 'На этом профиле оба порядка совпали.'
    : fallback[data.policy] || 'Новая модель временно недоступна. Показываем исходный порядок.';
  $('reason').hidden = c.learned && Boolean(c.entered || c.left || c.moved);
  renderLists();
  $('results').hidden = false;
}

function message(title, detail, empty) {
  $('messageTitle').textContent = title;
  $('messageText').textContent = detail;
  $('rate').hidden = !empty;
  $('retry').hidden = empty;
  $('problem').hidden = false;
  $('notice').textContent = title + '. ' + detail;
}

function setSide(side) {
  $('lanes').dataset.side = side;
  for (const button of document.querySelectorAll('button[data-side]')) {
    button.setAttribute('aria-pressed', String(side === button.dataset.side));
  }
}

async function load(id) {
  request?.abort();
  request = new AbortController();
  const {signal} = request;
  const retryFocused = document.activeElement === $('retry');
  profile = id;
  onlySwaps = false;
  comparison = null;
  setSide('after');
  for (const button of document.querySelectorAll('[data-profile]')) {
    button.setAttribute('aria-pressed', String(id === button.dataset.profile));
    if (retryFocused && id === button.dataset.profile) button.focus();
  }
  $('explanation').textContent = explanations[id];
  $('problem').hidden = $('results').hidden = true;
  $('before').replaceChildren();
  $('after').replaceChildren();
  $('paths').replaceChildren();
  $('notice').className = '';
  $('notice').textContent = 'Сравниваем рекомендации…';
  try {
    const response = await fetch('/api/movies/order?profile=' + id, {signal, cache: 'no-store'});
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (signal.aborted) return;
    if (data.profile !== id || !Array.isArray(data.baseline) || !Array.isArray(data.ranked)) {
      throw new Error('profile mismatch');
    }
    $('notice').className = 'sr';
    if (data.policy === 'cold' || (!data.signals && id === 'mine')) {
      message('Начните с оценки фильма', 'Найдите фильм в каталоге и выберите «Нравится» или «Не моё». Затем вернитесь сюда.', true);
    } else if (!data.baseline.length || (data.policy === 'learned' && !data.ranked.length)) {
      message('Нет фильмов для сравнения', 'Попробуйте другой профиль или оцените ещё несколько фильмов.', true);
    } else {
      display(data);
    }
  } catch {
    if (signal.aborted) return;
    $('notice').className = 'sr';
    message('Сравнение сейчас недоступно', 'Проверьте подключение или повторите запрос позже.', false);
  }
}

function openFromURL() {
  const url = new URL(location.href);
  const id = url.searchParams.get('profile');
  if (Object.hasOwn(explanations, id)) return load(id);
  url.searchParams.set('profile', 'animation');
  history.replaceState(null, '', url);
  return load('animation');
}

for (const button of document.querySelectorAll('button[data-profile]')) {
  button.addEventListener('click', () => {
    const url = new URL(location.href);
    const id = button.dataset.profile;
    if (id !== profile) {
      url.searchParams.set('profile', id);
      history.pushState(null, '', url);
    }
    load(id);
  });
}
for (const button of document.querySelectorAll('button[data-side]')) {
  button.addEventListener('click', () => setSide(button.dataset.side));
}
$('swaps').addEventListener('click', () => {
  if (!comparison?.learned) return;
  onlySwaps = !onlySwaps;
  renderLists();
});
$('retry').addEventListener('click', () => load(profile));
window.addEventListener('popstate', openFromURL);
window.addEventListener('pageshow', event => {
  if (event.persisted && profile === 'mine') load('mine');
});
openFromURL();
