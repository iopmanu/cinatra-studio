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

export function tastePicker(api, saved) {
  const dialog = $('taste-dialog'), input = $('pick-search'), options = $('pick-options');
  const chosen = $('pick-chosen'), save = $('pick-save'), more = $('pick-more'), info = $('pick-info');
  const picks = new Map();
  let controller, delay, saving = false, loading = false, status = '';
  let films = [], offset = 0, end = false;

  function draw() {
    chosen.replaceChildren(...[...picks.values()].map(movie => {
      const chip = make('button', name(movie) + ' ×');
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
      decorate(poster, movie.id);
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
    options.setAttribute('aria-busy', String(loading));
    info.textContent = status || (picks.size === 3 ? 'Выбрано три фильма. Чтобы заменить один, снимите отметку.' :
      picks.size ? 'Выбрано ' + picks.size + ' из 3' : 'Оценённые и скрытые фильмы не показываем.');
    save.disabled = saving || !picks.size;
    save.textContent = saving ? 'Сохраняем…' : 'Обновить ленту';
    more.disabled = saving || loading || (!offset && end && !status);
    more.textContent = !films.length && status && !end && !loading ? 'Повторить' : end ? 'В начало' : 'Другие фильмы';
    more.hidden = !loading && end && !offset;
    input.disabled = saving;
    $('close-taste').disabled = saving;
    dialog.querySelector('.taste-mode').inert = saving;
    dialog.querySelector('.taste-mode').hidden = picks.size > 0;
  }

  async function load(start) {
    controller?.abort();
    const request = controller = new AbortController();
    status = 'Ищем фильмы…';
    loading = true;
    films = [];
    draw();
    // Fetch in small batches. Skip already rated results while keeping an
    // exact next offset, even if only some rows from a batch were used.
    let next = start;
    const items = [];
    try {
      let total = Infinity;
      for (let round = 0; round < 14 && next < total && items.length < 6; round++) {
        const params = new URLSearchParams({official:1,limit:24,q:input.value.trim(),offset:next});
        const res = await api('/api/movies?' + params, {signal:AbortSignal.any([request.signal,AbortSignal.timeout(12000)])});
        const page = await res.json();
        if (request.signal.aborted) return;
        if (!page.available || !Array.isArray(page.items) || !Number.isInteger(page.total)) throw Error('unavailable');
        const rated = new Set(page.profile.filter(s => s.origin === 'manual').map(s => s.id));
        total = page.total;
        if (!page.items.length) break;
        for (const movie of page.items) {
          next++;
          if (!rated.has(movie.id)) items.push(movie);
          if (items.length === 6) break;
        }
      }
      offset = next;
      end = next >= total;
      films = items;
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
  dialog.addEventListener('close', cancel);
  save.onclick = async () => {
    if (!picks.size || saving) return;
    cancel();
    saving = true;
    loading = false;
    status = '';
    draw();
    let result;
    try {
      const res = await api('/api/feed/favorites', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ids:[...picks.keys()]})});
      result = await res.json();
    } catch (error) {
      saving = false;
      if (error.message === '409') {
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
    open() {
      dialog.scrollTop = 0;
      picks.clear();
      input.value = '';
      load(0);
    }
  };
}
