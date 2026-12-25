// Explicit, additive likes only. Browsing this picker is not a playback or a
// film-feed impression. Save the entire selection atomically before refreshing.
import {decorate} from '/movies/covers.js';
import {categories} from '../genres.js';

const $ = id => document.getElementById(id);
const name = movie => movie.ruTitle || movie.title;
const make = (tag, text) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
};

function field(tag, id, text) {
  const el = make(tag, text);
  el.id = id;
  return el;
}

export function tastePicker(api, saved, saveLabel = 'Обновить ленту') {
  const dialog = $('taste-dialog'), mode = dialog.querySelector('.taste-mode');
  const input = field('input','pick-search');
  const label = field('label','pick-size','Весь каталог');
  label.htmlFor = input.id;
  Object.assign(input, {type:'search',maxLength:100,autocomplete:'off',placeholder:'Например, Матрица'});
  input.setAttribute('aria-label','Найти фильм в MovieLens');
  const chosen = field('div','pick-chosen'), options = field('div','pick-options');
  chosen.setAttribute('aria-label','Выбрано');
  options.setAttribute('aria-label','Фильмы');
  const info = field('div','pick-info'), preview = field('div','pick-preview');
  info.setAttribute('role','status');
  preview.hidden = true;
  const save = field('button','pick-save',saveLabel), more = field('button','pick-more','Другие фильмы');
  save.disabled = true;
  const actions = make('div');
  actions.className = 'picker-actions';
  actions.append(more,save);
  const help = make('p','Выберите до трёх любимых фильмов. Вы увидите прогноз до сохранения лайков на неделю.');
  $('taste-picker').replaceChildren(help,label,input,chosen,options,info,preview,actions);
  const picks = new Map();
  let controller, delay, saving = false, loading = false, status = '';
  let films = [], offset = 0, end = false;

  // Searching and loading the next six options must not discard an active
  // preview. Replace it only when a pick, another tab or the dialog changes.
  let pending, timer, key = '';
  function resetPreview() {
    pending?.abort();
    clearTimeout(timer);
    key = '';
    preview.replaceChildren();
    preview.hidden = true;
    dialog.classList.remove('view-all');
  }

  function renderPreview({items, entered}) {
    const top = make('div');
    const title = make('strong','«Для меня» в каталоге');
    const difference = make('span',entered ? 'Заменим ' + entered + ' из 10' : 'Тот же состав');
    difference.setAttribute('role','status');
    top.append(title, difference);
    const list = make('ol');
    for (const [index,movie] of items.entries()) {
      const row = make('li');
      row.dataset.id = movie.id;
      const position = make('span',String(index + 1));
      const caption = make('b',name(movie));
      caption.title = [name(movie),movie.year].filter(Boolean).join(' · ');
      const prior = movie.previousPosition;
      const shift = prior == null ? 'Вошёл в топ' : prior === index+1 ? 'Без изменений' : 'Было №' + prior;
      const change = make('small',shift);
      if (prior == null) change.className = 'entered';
      row.append(position,caption,change);
      list.append(row);
    }
    preview.replaceChildren(top,list);
    if (items.length > 3) {
      const toggle = make('button','Показать всю десятку');
      toggle.setAttribute('aria-expanded','false');
      toggle.onclick = () => {
        const expanded = list.classList.toggle('expanded');
        dialog.classList.toggle('view-all',expanded);
        toggle.textContent = expanded ? 'Вернуться к выбору' : 'Показать всю десятку';
        dialog.scrollTop = 0;
        toggle.setAttribute('aria-expanded',String(expanded));
      };
      preview.insertBefore(toggle,list);
    }
  }

  function forecast() {
    const ids = [...picks.keys()];
    const next = ids.join(',');
    if (key === next) return;
    resetPreview();
    if (!next || !dialog.open || saving) return;
    key = next;
    preview.hidden = false;
    preview.textContent = 'Сравниваем с вашей десяткой…';
    const request = pending = new AbortController();
    timer = setTimeout(async () => {
      try {
        const page = await api('/api/feed/favorites/preview', {
          method:'POST', body:JSON.stringify({ids}),headers:{'Content-Type':'application/json'},
          signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)])
        });
        if (request.signal.aborted) return;
        if (!page.items?.length) throw Error('empty');
        renderPreview(page);
      } catch (error) {
        if (request.signal.aborted) return;
        if (error.message === '409' || error.status === 409) {
          preview.textContent = 'Профиль изменился. Проверьте выбор.';
          return;
        }
        const retry = make('button','Повторить сравнение');
        retry.onclick = () => { resetPreview(); forecast(); };
        preview.replaceChildren('Сейчас нет прогноза. Вы всё ещё можете сохранить оценки.', retry);
      }
    }, 160);
  }

  function draw() {
    chosen.replaceChildren(...[...picks.values()].map(movie => {
      const chip = make('button');
      chip.append(make('span',name(movie)), document.createTextNode(' ×'));
      chip.title = name(movie);
      chip.setAttribute('aria-label', 'Убрать из выбора «' + name(movie) + '»');
      chip.disabled = saving;
      chip.onclick = () => {
        picks.delete(movie.id);
        draw();
        (chosen.querySelector('button') || input).focus();
      };
      return chip;
    }));
    options.replaceChildren(...films.map(movie => {
      const button = make('button');
      const active = picks.has(movie.id);
      button.dataset.movie = movie.id;
      button.setAttribute('aria-pressed', String(active));
      button.disabled = saving || loading || (!active && picks.size === 3);
      const poster = make('span');
      decorate(poster, movie);
      const heading = make('b', name(movie));
      const details = make('small', [movie.year, categories[movie.genres[0]]].filter(Boolean).join(' · '));
      button.title = name(movie);
      button.append(poster, heading, details);
      button.onclick = () => {
        if (active) picks.delete(movie.id);
        else if (picks.size < 3) picks.set(movie.id, movie);
        draw();
        options.querySelector('[data-movie="' + movie.id + '"]')?.focus({preventScroll:true});
      };
      return button;
    }));
    dialog.classList.toggle('has-picks',picks.size>0);
    options.setAttribute('aria-busy', String(loading));
    info.classList.toggle('selection-note',!status && picks.size>0);
    info.textContent = status || (picks.size === 3 ? 'Выбрано три фильма. Чтобы заменить один, снимите отметку.' :
      picks.size ? 'Выбрано ' + picks.size + ' из 3' : 'Оценённые и скрытые фильмы не показываем.');
    save.disabled = saving || !picks.size;
    save.textContent = saving ? 'Сохраняем…' : saveLabel;
    more.disabled = saving || loading || (!offset && end && !status);
    more.textContent = !films.length && status && !end && !loading ? 'Повторить' : end ? 'В начало' : 'Другие фильмы';
    more.hidden = !loading && end && !offset;
    input.disabled = saving;
    $('close-taste').disabled = saving;
    if (mode) {
      mode.inert = saving;
      mode.hidden = picks.size > 0;
    }
    forecast();
  }

  async function load(start) {
    controller?.abort();
    const request = controller = new AbortController();
    status = 'Ищем фильмы…';
    loading = true;
    films = [];
    draw();
    try {
      const params = new URLSearchParams({q:input.value.trim(),offset:start});
      const page = await api('/api/feed/favorites?' + params, {signal:AbortSignal.any([request.signal,AbortSignal.timeout(12000)])});
      if (request.signal.aborted) return;
      if (!page.available || !Array.isArray(page.items) || !Number.isInteger(page.total)) throw Error('unavailable');
      if (Number.isSafeInteger(page.catalogSize)) {
        $('pick-size').textContent = 'Весь каталог · ' + new Intl.NumberFormat('ru-RU').format(page.catalogSize);
      }
      const items = page.items;
      // Keep selections from a title search on the first unfiltered screen.
      // Advance by consumed results only, so "Другие фильмы" never skips a row.
      films = [];
      if (!start && !params.get('q')) films.push(...picks.values());
      offset = start;
      for (const film of items) {
        if (films.length >= items.length) break;
        if (!films.some(other => other.id === film.id)) films.push(film);
        offset++;
      }
      end = offset >= page.total;
      status = items.length ? '' : 'Нет новых фильмов. Попробуйте другое название.';
      if (!start && end) offset = 0;
    } catch {
      if (request.signal.aborted) return;
      offset = start;
      end = false;
      status = 'Не удалось загрузить список.';
    } finally {
      if (!request.signal.aborted) {
        loading = false;
        draw();
      }
    }
  }

  function cancel() {
    controller?.abort();
    clearTimeout(delay);
  }
  input.oninput = () => {
    cancel();
    films = [];
    loading = true;
    status = 'Ищем фильмы…';
    draw();
    delay = setTimeout(() => load(0), 230);
  };
  more.onclick = () => load(end ? 0 : offset);
  dialog.addEventListener('cancel', e => { if (saving) e.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) { cancel(); resetPreview(); } });
  save.onclick = async () => {
    if (!picks.size || saving) return;
    cancel();
    saving = true;
    resetPreview();
    loading = false;
    status = '';
    draw();
    let result;
    try {
      result = await api('/api/feed/favorites', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ids:[...picks.keys()]})});
    } catch (error) {
      saving = false;
      if (error.message === '409' || error.status === 409) {
        picks.clear();
        await load(0);
        status = 'Оценки изменились в другой вкладке. Выберите фильмы заново.';
      } else status = 'Не удалось подтвердить сохранение. Попробуйте ещё раз.';
      draw();
      return;
    }
    saving = false;
    picks.clear();
    draw();
    dialog.close();
    await saved(result.added);
  };
  return {
    changed() {
      if (!dialog.open || saving) return;
      resetPreview();
      picks.clear();
      load(0).then(() => {
        if (!dialog.open || picks.size) return;
        status = 'Оценки изменились в другой вкладке. Проверьте выбор.';
        draw();
      });
    },
    open() {
      resetPreview();
      dialog.scrollTop = 0;
      picks.clear();
      input.value = '';
      load(0);
    }
  };
}
