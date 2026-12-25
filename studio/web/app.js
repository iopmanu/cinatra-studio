'use strict';
const $ = id => document.getElementById(id);
const video = $('video');
const params = new URLSearchParams(location.search);
const training = params.get('training') === '1';
const pageSize = 10;
const selection = new Map();
let job, data, current, mode = 'editor', sorting = 'rank', page = 0;
let eventQueue = Promise.resolve(), loadToken = 0, uploadToken = 0, timer;
let opened = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stamp = time => {
  const tenths = Math.floor((time + 1e-6) * 10);
  const pad = n => String(n).padStart(2, '0');
  const hours = Math.floor(tenths/36000);
  return (hours ? pad(hours) + ':' : '') + pad(Math.floor(tenths/600)%60) + ':' + pad(Math.floor(tenths/10)%60) + '.' + tenths%10;
};
const range = clip => stamp(clip.start) + '–' + stamp(clip.end);
const points = x => Number.isFinite(x) ? Math.round(x * 100) : '—';
const pathFor = id => '/api/jobs/' + encodeURIComponent(id);
const byTime = (a, b) => a.start - b.start || a.id.localeCompare(b.id);
let matches = [], searchToken = 0;
const ordered = () => sorting === 'match' ? matches : sorting === 'time' ? [...data.clips].sort(byTime) : data.clips;
const pressed = (button, value) => button.setAttribute('aria-pressed', String(value));

function el(tag, cls, text) {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text != null) item.textContent = text;
  return item;
}
function icon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}
function thumbnail(clip) {
  const img = el('img');
  img.alt = '';
  img.src = clip.poster;
  return img;
}
function speak(text) {
  clearTimeout(timer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  timer = setTimeout(() => { $('toast').hidden = true; }, 3800);
}
function confirmAction(question, explanation, label, action) {
  $('question').textContent = question;
  $('explanation').textContent = explanation;
  $('accept').textContent = label;
  $('accept').onclick = () => {
    $('confirm').close();
    action();
  };
  $('confirm').onclose=()=>{ if (!$('confirm').open) $('accept').onclick=null; };
  $('confirm').showModal();
}
function showDialog(id) {
  video.pause();
  $(id).showModal();
}
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});

async function request(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(options.body instanceof FormData ? 180000 : 18000),
      ...options,
    });
  } catch {
    throw new Error('Сервер не отвечает. Проверьте подключение и повторите попытку.');
  }
  let result;
  try { result = await response.json(); }
  catch { throw new Error('Не удалось получить данные. Попробуйте обновить страницу.'); }
  if (!response.ok) throw Object.assign(new Error(result.error || 'Не удалось выполнить запрос.'), {status:response.status});
  return result;
}
const post = (path, value) => request(path, {
  method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(value),
});

// Keep events in playback order. A fresh ranking waits for pending interactions.
function track(clip, type) {
  if (training) return;
  const payload = {jobId: job.id, clipId: clip.id, type};
  eventQueue = eventQueue.then(() => post('/api/events', payload))
    .catch(() => speak('Не удалось обновить историю. Подборка осталась в браузере.'));
}
const contextPlayer = createContextPlayer({$,stamp,range,showDialog,byTime});
$('contextOpen').onclick = () => contextPlayer.open(job,current,data.clips);
const review = createReview({
  $, el, thumbnail, range, points, selection, showDialog, ordered,
  goTo(id) {
    const items = ordered(), index = items.findIndex(c => c.id===id);
    if (index<0) return;
    renderPage(Math.floor(index/pageSize),items[index]);
    $('list').querySelector('.active').scrollIntoView({block:'nearest'});
    $('reviewTools').scrollIntoView({block:'start'});
    $('choose').focus({preventScroll:true});
  }
});
const promoEditor = createPromoEditor({
  $, el, thumbnail, icon, byTime, pathFor, downloadCsv, confirmAction, showDialog, training,
  captions:() => draftEditor.captions(), saveSrt:(cues,suffix) => draftEditor.saveSrt(cues,suffix)
});
const draftEditor = createDraftEditor({
  $, el, thumbnail, icon, pathFor, request, showDialog, confirmAction, speak, training, selection, promoEditor, drawSelection, excludedByEditor:review.excluded
});
const publisher = createPublisher({
  $, el, thumbnail, icon, pathFor, request, post, showDialog, speak, training, selection, byTime, range
});
function drawSelection(replacement) {
  if(job && !training) {
    // Keep each film's draft in this tab only, independently of viewing history.
    try { sessionStorage.setItem('selection/'+job.id, JSON.stringify([...selection.keys()])); } catch {}
  }
  const count = selection.size;
  $('count').textContent = count ? 'Выбрано сцен · ' + count : 'Подборка';
  $('hint').textContent = count ? 'Таймкоды для монтажа' : 'Выберите три сцены кнопкой «+»';
  review.paint(current);
  publisher.refreshSelection();
  promoEditor.sync(job, selection, replacement);
  $('save').disabled = $('clear').disabled = count === 0;
  $('slots').replaceChildren();
  for (const clip of [...selection.values()].slice(0, 3)) {
    const slot = el('button');
    slot.title = 'Убрать из подборки · ' + clip.title;
    slot.setAttribute('aria-label', slot.title);
    const remove = el('span');
    remove.append(icon('close'));
    slot.append(thumbnail(clip), remove);
    slot.onclick = () => toggle(clip);
    $('slots').append(slot);
  }
  for (let i = count; i < 3; i++) $('slots').append(el('span', '', String(i + 1).padStart(2,'0')));
  if (count > 3) $('slots').append(el('span', '', '+' + (count - 3)));
  for (const button of $('list').querySelectorAll('.mark')) {
    const chosen = selection.has(button.dataset.id);
    pressed(button, chosen);
    button.replaceChildren(icon(chosen ? 'check' : 'plus'));
    button.title = chosen ? 'Убрать из подборки' : 'В подборку';
  }
  for (const tick of $('timeline').children) tick.classList.toggle('chosen', selection.has(tick.dataset.id));
  if (current) {
    const chosen = selection.has(current.id);
    pressed($('choose'), chosen);
    $('choose').replaceChildren(icon(chosen ? 'check' : 'plus'), el('span', '', chosen ? 'В подборке' : 'В подборку'));
  }
}
function toggle(clip) {
  if (selection.has(clip.id)) {
    selection.delete(clip.id);
    track(clip, 'deselect');
  } else {
    selection.set(clip.id, clip);
    track(clip, 'select');
  }
  drawSelection();
}
$('choose').onclick = () => toggle(current);
$('clear').onclick = () => {
  for (const clip of selection.values()) track(clip, 'deselect');
  selection.clear();
  drawSelection();
};

function showDetails(clip) {
  const f = clip.features || {};
  const values = [
    ['Баллы', points(clip.score) + ' из 100'],
    ['Качество кадра', points(clip.quality)],
    ['Динамика', points(f.motion)],
    ['Яркость', points(f.brightness)],
    ['Контраст', points(f.contrast)],
    ['Звук', Number.isFinite(f.audioDb) ? f.audioDb.toFixed(1) + ' дБ' : 'Нет данных'],
  ];
  if (mode === 'feed') values.push(['Сходство с историей', clip.affinity?.toFixed(2) ?? '—']);
  if (job.source) values.push(['MovieLens', job.source.title + ' · ' + points(clip.sourceScore)]);
  else if (job.sourceId) values.push(['MovieLens', 'Нет данных для ID ' + job.sourceId]);
  $('features').replaceChildren();
  for (const [key, value] of values) {
    const pair = el('div');
    pair.append(el('dt', '', key), el('dd', '', value));
    $('features').append(pair);
  }
  $('reason').textContent = (clip.rankReason || '') + ' Баллы помогают сравнивать сцены внутри видео. Они не прогнозируют просмотры.';
  $('engine').textContent = [data.model, data.engine].filter(Boolean).join(' · ');
}

function preview(clip, play = false) {
  video.pause();
  current = clip;
  opened = false;
  $('videoError').hidden = true;
  video.poster = clip.poster;
  video.src = clip.src;
  $('clip').href = clip.src;
  $('clip').download = 'cinatra-' + clip.id + '.mp4';
  $('scene').textContent = clip.title;
  const offset = job.sourceStartSec || 0;
  $('origin').hidden = !offset;
  $('origin').textContent = offset ? 'В фильме '+range({start:offset+clip.start,end:offset+clip.end}) : '';
  $('interval').textContent = (offset ? 'В эпизоде ' : '') + range(clip) + ' · ' + (clip.end - clip.start).toFixed(1) + ' с';
  $('brief').textContent = clip.reason || '';
  for (const row of $('list').children) {
    row.classList.toggle('active', row.dataset.id === clip.id);
    row.firstElementChild.setAttribute('aria-current', String(row.dataset.id === clip.id));
  }
  for (const tick of $('timeline').children) tick.setAttribute('aria-current', String(tick.dataset.id === clip.id));
  showDetails(clip);
  drawSelection();
  if (play) {
    if (matchMedia('(max-width:860px)').matches) video.scrollIntoView({block:'start'});
    video.play().catch(error => {
      if (error.name !== 'AbortError' && current === clip) speak('Нажмите кнопку воспроизведения в плеере.');
    });
  }
}
video.onplaying = () => {
  if (!opened && current && !video.paused) {
    track(current, 'open');
    opened = true;
  }
};
video.onended = () => {
  const ranges = video.played;
  let watched = 0;
  for (let i = 0; i < ranges.length; i++) watched += ranges.end(i) - ranges.start(i);
  if (current && opened && video.duration > 0 && watched >= video.duration * .9) track(current, 'finish');
  opened = false;
  video.load();
};
video.onerror = () => { if (video.error) $('videoError').hidden = false; };
$('clip').onclick = () => track(current, 'download');

function renderPage(index, clip) {
  const clips = ordered();
  page = index;
  const start = page * pageSize;
  const visible = clips.slice(start, start + pageSize);
  $('list').replaceChildren();
  for (const item of visible) {
    const row = el('article');
    row.dataset.id = item.id;
    const button = el('button', 'preview');
    button.setAttribute('aria-label', 'Смотреть ' + item.title + ' · ' + range(item));
    const thumb = el('span','thumb');
    const play = el('span','play');
    play.append(icon('play'));
    thumb.append(thumbnail(item), play);
    const text = el('span','copy');
    text.append(el('b','',item.title), el('small','mono', range(item)));
    if(mode==='feed' && item.was && item.was!==item.now){
      const direction=item.was>item.now?'↑':'↓';
      text.append(el('small','move '+(item.was>item.now?'higher':'lower'),direction+' '+item.was+' → '+item.now+' место'));
    }
    const score = el('span','score');
    score.title = 'Баллы из 100';
    score.append(icon('meter'), String(points(item.score)));
    button.append(thumb, text, score);
    button.onclick = () => preview(item, true);
    const mark = el('button', 'mark');
    mark.setAttribute('aria-label', 'В подборку · ' + item.title);
    mark.dataset.id = item.id;
    mark.onclick = () => toggle(item);
    row.append(button, mark);
    $('list').append(row);
  }
  $('list').scrollTop = 0;
  $('paging').hidden = clips.length <= pageSize;
  $('range').textContent = (start + 1) + '–' + (start + visible.length) + ' из ' + clips.length;
  $('previous').disabled = page === 0;
  $('nextPage').disabled = start + visible.length >= clips.length;
  preview(clip || visible[0]);
}
function drawTimeline() {
  $('timeline').replaceChildren();
  for (const item of [...data.clips].sort(byTime)) {
    const button = el('button');
    button.dataset.id = item.id;
    button.title = item.title + ' · ' + range(item);
    button.setAttribute('aria-label', button.title);
    button.onclick = () => {
      const index = ordered().indexOf(item);
      if (Math.floor(index / pageSize) !== page) renderPage(Math.floor(index / pageSize));
      preview(item, true);
      $('list').querySelector('.active').scrollIntoView({block:'nearest'});
      if (matchMedia('(max-width:860px)').matches) video.scrollIntoView({block:'start'});
    };
    $('timeline').append(button);
  }
}
function clearSearch(){
  searchToken++;
  matches = [];
  $('findMoment').removeAttribute('aria-busy');
  $('momentText').value = '';
  $('momentResult').hidden = true;
}
$('momentReset').onclick = () => {
  order('rank');
  $('momentText').focus();
};
$('momentText').addEventListener('input', () => {
  if (!$('momentText').value && !$('momentResult').hidden) order('rank');
});
$('findMoment').onsubmit = async event => {
  event.preventDefault();
  if (training || !job || mode !== 'editor') return;
  const query = $('momentText').value.trim();
  if (query.length < 2) return speak('Добавьте пару слов о том, что происходит в кадре.');
  const token = ++searchToken, project = job;
  $('momentStatus').textContent = 'Сравниваем кадры…';
  $('momentResult').hidden = false;
  $('findMoment').setAttribute('aria-busy','true');
  try {
    const result = await request('/api/search', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({jobId:project.id,query}),
    });
    if (token !== searchToken || project !== job) return;
    const ranks = new Map(result.items.map((hit,i)=>[hit.id,i]));
    if (!ranks.size) throw new Error('Для этого видео нет данных о кадрах.');
    matches = [...data.clips].sort((a,b)=>(ranks.get(a.id)??Infinity)-(ranks.get(b.id)??Infinity));
    order('match');
    $('momentStatus').textContent = 'Сначала по сходству с «'+query+'». Баллы показывают качество сцены.';
  } catch(error) {
    if (token !== searchToken) return;
    if (sorting === 'match') {
      sorting = 'rank';
      pressed($('rank'),true);
      renderPage(0);
    }
    $('momentStatus').textContent = error.message;
  } finally {
    if (token === searchToken) $('findMoment').removeAttribute('aria-busy');
  }
};
function order(key) {
  if (key !== 'match') clearSearch();
  sorting = key;
  for (const id of ['rank','time']) pressed($(id), id === key);
  renderPage(0);
}
$('rank').onclick = () => order('rank');
$('time').onclick = () => order('time');
$('previous').onclick = () => renderPage(page - 1);
$('nextPage').onclick = () => renderPage(page + 1);

function renderJob() {
  const personal = mode === 'feed';
  $('project').hidden = $('tray').hidden = false;
  $('failure').hidden = true;
  $('tag').textContent = training ? 'Учебный режим' : job.demo ? 'Пример' : 'Моё видео';
  const plural = new Intl.PluralRules('ru').select(data.clips.length);
  const unit = {one:'сцена',few:'сцены',many:'сцен'}[plural] || 'сцен';
  $('meta').textContent = stamp(job.duration).split('.')[0] + ' · ' + data.clips.length + ' ' + unit;
  $('title').textContent = job.title;
  if (job.sourceStartSec != null) $('meta').textContent = 'Эпизод с '+stamp(job.sourceStartSec).split('.')[0]+' · '+$('meta').textContent;
  $('total').textContent = data.clips.length;
  $('credit').hidden = !job.credit;
  $('credit').textContent = job.credit || '';
  $('credit').href = job.url || '#';
  $('synopsis').hidden = !job.sourceId;
  $('synopsis').replaceChildren();
  if(job.sourceId) {
    const film = el('a','', 'MovieLens №' + job.sourceId);
    film.href = '/movies/?q=' + encodeURIComponent(job.sourceId);
    $('synopsis').append(film);
    if(job.description)$('synopsis').append(' · ' + job.description);
  }
  const personalized = personal && Array.isArray(data.sourceOrder);
  drawFilms(personalized ? data.sourceOrder : null);
  for (const tab of strip.children) pressed(tab,tab.dataset.id===job.id);
  alignFilms();
  $('vertical').hidden = training;
  $('vertical').href = '/feed/';
  $('library').hidden = training;
  $('personal').hidden = $('rerank').hidden = $('history').hidden = !personal;
  $('personal').textContent = personalized ? 'Рекомендации по сценам' : 'По вашим просмотрам';
  $('findMoment').hidden = training || personal || !canSearch;
  $('sorting').hidden = personal;
  pressed($('editor'), !personal);
  pressed($('feed'), personal);
  $('feed').querySelector('span').textContent = personal ? 'К отбору сцен' : 'По моему вкусу';
  $('feed').title = personal ? 'Открыть монтаж и выбор сцен' : 'Пересортировать сцены открытого видео по вашей истории';
  let notice = '';
  if (training) notice = 'Здесь показаны готовые результаты для примера. Новые файлы и действия не отправляются на сервер.';
  if (personalized) notice = data.historyCount || data.opinionCount
    ? 'Учитываем просмотры, выбор сцен и оценки фильмов. «Обновить порядок» пересчитает порядок фильмов и сцен.'
    : 'Пока мало данных о ваших вкусах. Откройте несколько сцен или оцените фильмы в MovieLens и обновите ленту.';
  else if (personal) notice = data.historyCount || data.opinionCount
    ? 'Учитываем просмотры и оценки. Обновите ленту после просмотра. Порядок меняется внутри этого фильма.'
    : 'Откройте несколько сцен и обновите ленту. Сервис учитывает просмотры и выбор за последние семь дней.';
  if (job.sampling?.mode === 'highlights' && !personal) {
    const {windows,screening} = job.sampling;
    notice = 'Выбрали моменты из ' + windows + ' частей видео. Время указано от начала исходника.';
    if (screening?.review) notice += ' Похожих кадров много, проверьте подборку.';
  }
  $('notice').textContent = notice;
  $('notice').hidden = !notice;
  if (!training) review.sync(job, data.clips, !personal);
  draftEditor.sync(job, data.clips);
  publisher.sync(job, data.clips);
  drawTimeline();
  order('rank');
}

function loadProject(nextJob, nextMode = 'editor') {
  const load=()=>fetchProject(nextJob,nextMode);
  return job && job.id!==nextJob.id ? draftEditor.protect(load,'Сменить видео') : load();
}
async function fetchProject(nextJob, nextMode) {
  const token = ++loadToken;
  $('loading').hidden = Boolean(job);
  $('failure').hidden = true;
  try {
    if (nextMode === 'feed') await eventQueue;
    const result = await request(pathFor(nextJob.id) + '/clips?mode=' + nextMode);
    if (loadToken !== token) return;
    if (nextMode === 'feed' && !result.clips?.length) {
      const key = nextJob.sourceId ? 'movie:'+nextJob.sourceId : 'file:'+nextJob.id;
      if (result.hiddenFilms?.some(film => film.filmKey === key)) {
        return confirmAction('Фильм скрыт из рекомендаций',
          '«'+nextJob.title+'» можно открыть в режиме «Отбор сцен». В ленте фильм останется скрытым.',
          'В отбор сцен', () => fetchProject(nextJob,'editor'));
      }
    }
    if (!result?.clips?.length) throw new Error('Сцен пока нет. Выберите другое видео или откройте пример.');
    if(nextMode==='feed' && job?.id===nextJob.id){
      const prev=new Map(data.clips.map((c,index)=>[c.id,index+1]));
      result.clips.forEach((c,index)=>{c.was=prev.get(c.id);c.now=index+1;});
    }
    if (job?.id !== nextJob.id) {
      selection.clear();
      if (!training) {
        try {
          const ids=new Set(JSON.parse(sessionStorage.getItem('selection/'+nextJob.id)||'[]'));
          for(const clip of result.clips)if(ids.has(clip.id))selection.set(clip.id,clip);
        } catch {}
      }
      $('feedback').reset();
      $('feedback').hidden = false;
      $('feedbackStatus').hidden = true;
      $('survey').open = false;
    }
    // An item can have different scores in the editor and in the personalised feed.
    const currentById = new Map(result.clips.map(c => [c.id,c]));
    for (const id of selection.keys()) {
      if (currentById.has(id)) selection.set(id,currentById.get(id));
      else selection.delete(id);
    }
    job = nextJob;
    mode = nextMode;
    data = result;
    renderJob();
    if (!training) history.replaceState(null,'','/?job=' + encodeURIComponent(job.id));
  } catch (error) {
    if (token !== loadToken) return;
    if (job) speak(error.message);
    else failure(error.message);
  } finally {
    if (token === loadToken) $('loading').hidden = true;
  }
}
function failure(message, title='Не удалось открыть проект') {
  $('failureTitle').textContent = title;
  $('openLibrary').hidden = training;
  $('loading').hidden = true;
  $('failure').hidden = false;
  $('problem').textContent = message;
}
const strip = $('filmStrip');
let examples = [], editorialShelf;
function filmArrows() {
  $('filmPrev').disabled = strip.scrollLeft < 1;
  $('filmNext').disabled = strip.scrollWidth - strip.clientWidth - strip.scrollLeft < 1;
  $('filmFirst').hidden = $('filmPrev').disabled;
}
function alignFilms() {
  if (strip.hidden || !strip.clientWidth) return;
  strip.style.removeProperty('--film-width');
  $('filmPrev').hidden = $('filmNext').hidden = strip.scrollWidth <= $('filmShelf').clientWidth + 1;
  if (!$('filmNext').hidden) {
    // Fit whole cards between the arrows, including when scrolled to the last page.
    const gap = parseFloat(getComputedStyle(strip).columnGap);
    const count = Math.max(1,Math.floor((strip.clientWidth+gap)/(strip.firstElementChild.offsetWidth+gap)));
    strip.style.setProperty('--film-width', ((strip.clientWidth+gap)/count-gap)+'px');
  }
  const current = strip.querySelector('[aria-pressed=true]')?.getBoundingClientRect();
  const bounds = strip.getBoundingClientRect();
  if (current && (current.left < bounds.left || current.right > bounds.right)) {
    strip.scrollLeft += current.left - bounds.left;
  }
  filmArrows();
}
function scrollFilms(direction) {
  if (strip.children.length < 2) return;
  const step = strip.children[1].offsetLeft - strip.children[0].offsetLeft;
  const page = Math.max(1,Math.round(strip.clientWidth / step));
  strip.scrollBy({left:direction * step * page,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant':'smooth'});
}
$('filmFirst').onclick = () => {
  strip.scrollLeft = 0;
  strip.firstElementChild?.focus({preventScroll:true});
};
$('filmPrev').onclick = () => scrollFilms(-1);
$('filmNext').onclick = () => scrollFilms(1);
strip.onscroll = filmArrows;
new ResizeObserver(alignFilms).observe($('filmShelf'));
function exampleTitle(item) {
  return item.sourceStartSec == null ? item.title :
    item.title+' · '+stamp(item.sourceStartSec).split('.')[0];
}
function drawFilms(sourceOrder) {
  // Switching films in the editor should keep the shelf, focus and poster requests intact.
  if (!sourceOrder && editorialShelf === examples) return;
  editorialShelf = sourceOrder ? null : examples;
  // The global ranking can also contain uploads. Studio tabs are always drawn
  // from the original demo list and never provide access to somebody else's job.
  const ranks = new Map();
  let films = examples;
  if (sourceOrder) {
    const hidden = new Set(data.hiddenFilms?.map(film=>film.filmKey));
    sourceOrder.forEach((source,index)=>{
      const rank = Number.isInteger(source.sourceRank) && source.sourceRank > 0 ? source.sourceRank : index+1;
      ranks.set(source.jobId,{...source,rank,index});
    });
    films = examples.filter(item => {
      const key = item.sourceId ? 'movie:'+item.sourceId : 'file:'+(item.groupId||item.id);
      return !hidden.has(key) && (ranks.has(item.id) || item.studioOnly);
    }).sort((a,b)=>(ranks.get(a.id)?.rank ?? Infinity) - (ranks.get(b.id)?.rank ?? Infinity) || (ranks.get(a.id)?.index ?? Infinity) - (ranks.get(b.id)?.index ?? Infinity));
  }
  const selected = ranks.get(job.id);
  $('filmReason').hidden = !selected?.reason || !job.demo;
  $('filmReason').textContent = selected?.reason && job.demo ? '№'+selected.rank+' для вас · '+selected.reason : '';
  $('filmOrder').hidden = !sourceOrder || !films.some(item=>ranks.has(item.id));
  $('filmShelf').hidden=strip.hidden=training || films.length < (sourceOrder ? 1 : 2);
  const focused = strip.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  strip.replaceChildren();
  if(strip.hidden)return;
  for(const item of films){
    const source = ranks.get(item.id);
    const button=el('button');
    button.type='button';
    button.dataset.id=item.id;
    const reason = source?.reason || (sourceOrder && !source ? 'Пример без места в рекомендациях' : '');
    button.title=[exampleTitle(item),reason].filter(Boolean).join(' · ');
    if (source) {
      button.dataset.rank=source.rank;
      button.append(el('span','film-rank','№'+source.rank));
    }
    const img=el('img');
    img.loading='lazy';
    img.src=source?.poster || '/media/'+item.id+'/c'+String(Math.floor(item.count/2)+1).padStart(2,'0')+'.jpg';
    img.alt='';
    const text=el('span');
    const at = item.sourceStartSec == null ? stamp(item.duration) : 'с ' + stamp(item.sourceStartSec);
    const unit = {one:'сцена',few:'сцены'}[new Intl.PluralRules('ru').select(item.count)] || 'сцен';
    text.append(el('b','',item.title),el('small','',at.split('.')[0]+' · '+item.count+' '+unit));
    button.append(img,text);
    button.onclick=()=>{ if(item.id!==job?.id)loadProject(item,mode); };
    strip.append(button);
    if (focused===item.id) button.focus({preventScroll:true});
  }
}
async function start(useDemo = false) {
  $('failure').hidden = true;
  $('loading').hidden = false;
  try {
    const {jobs} = await request('/api/jobs');
    examples = jobs.filter(item=>item.demo && item.status==='ready');
    const requested = useDemo || training ? 'demo' : new URLSearchParams(location.search).get('job');
    const chosen = jobs.find(item => item.id === requested && item.status === 'ready')
      || (!training && !requested && jobs.find(item=>item.id==='sintel')) || jobs.find(item => item.demo) || jobs.find(item => item.status === 'ready');
    $('back').hidden = !jobs.some(item => item.demo);
    if (!chosen) {
      return jobs.length
        ? failure('Статус обработки и удаление файлов доступны в разделе «Мои видео».','Пока нет готовых сцен')
        : failure('Нажмите «Загрузить видео» и выберите ролик от 6 секунд до 2 часов.','Откройте первое видео');
    }
    const personal = !training && !useDemo && params.get('mode') === 'feed';
    await loadProject(chosen, personal ? 'feed' : 'editor');
    const clipId = !training && !useDemo && params.get('clip');
    if (clipId && chosen.id === requested && job?.id === requested) {
      const index = ordered().findIndex(c => c.id === clipId);
      if (index < 0) speak('Эта сцена недоступна. Открыта первая.');
      else {
        renderPage(Math.floor(index / pageSize),ordered()[index]);
        const active = $('list').querySelector('.active');
        if (active) $('list').scrollTop = active.getBoundingClientRect().top - $('list').getBoundingClientRect().top;
        video.scrollIntoView({block:'nearest'});
      }
    }
    if(requested&&requested!==chosen.id)speak('Это видео недоступно. Открыт пример.');
  } catch (error) { failure(error.message); }
}
$('back').onclick = () => start(true);
$('retry').onclick = () => start();
let canSearch = false;
$('findScenes').hidden = true;
if (!training) request('/api/health').then(health => {
  canSearch = !!health?.sceneSearch;
  $('findScenes').hidden = !canSearch;
  $('findMoment').hidden = !canSearch || mode !== 'editor';
}).catch(()=>{});
$('cinema').hidden = $('vertical').hidden = $('catalog').hidden = $('linkMovie').hidden = $('feed').hidden = training;
$('feed').onclick = () => { if (job) loadProject(job,mode === 'feed' ? 'editor' : 'feed'); };
$('editor').onclick = () => { if (job) loadProject(job); };
$('rerank').onclick = () => loadProject(job,'feed');
$('history').onclick = () => confirmAction(
  'Сбросить историю?', 'Удалим историю по клипам за семь дней. Подборки и оценки в каталоге MovieLens сохранятся.', 'Сбросить',
  async () => {
    try {
      await eventQueue;
      await request('/api/events',{method:'DELETE'});
      await loadProject(job,'feed');
      speak('История удалена.');
    } catch (error) { speak(error.message); }
  }
);

// Private library. Jobs can be reopened without running the model again.
async function showLibrary() {
  showDialog('videos');
  $('jobs').textContent = 'Обновляем список…';
  try {
    const {jobs} = await request('/api/jobs');
    contextPlayer.reconcile(new Set(jobs.map(item=>item.id)));
    $('jobs').replaceChildren();
    if (!jobs.length) $('jobs').textContent = 'Здесь появятся ваши загрузки.';
    for (const item of jobs) {
      const row = el('div','job');
      const open = el('button','open');
      const status = {
        ready: (item.demo ? 'Пример · ' : publisher.label(item)) + stamp(item.duration).split('.')[0],
        pending:'В очереди', processing:'Идёт анализ', error:item.error
      };
      open.append(el('b','',exampleTitle(item)), el('small','',status[item.status]));
      open.disabled = item.status === 'error';
      open.onclick = () => {
        $('videos').close();
        if (item.status === 'ready') loadProject(item);
        else {
          showDialog('uploader');
          processUpload(async () => item.id);
        }
      };
      row.append(open);
      if (!item.demo && ['ready','error'].includes(item.status)) {
        const remove = el('button','button icon');
        remove.append(icon('trash'));
        remove.setAttribute('aria-label','Удалить ' + item.title);
        remove.onclick = () => confirmAction(
          'Удалить видео?', item.title + ' и его фрагменты будут удалены без возможности восстановления.', 'Удалить',
          async () => {
            try {
              await request(pathFor(item.id),{method:'DELETE'});
              contextPlayer.forget(item.id);
              review.forget(item.id);
              try { sessionStorage.removeItem('selection/'+item.id); } catch {}
              promoEditor.forget(item.id);
              draftEditor.forget(item.id);
              row.remove();
              if (item.id === job?.id) {
                video.pause();
                $('videos').close();
                location.replace('/');
              }
            } catch (error) { $('ttl').textContent = error.message; }
          }
        );
        row.append(remove);
      }
      $('jobs').append(row);
    }
  } catch (error) { $('jobs').textContent = error.message; }
}
$('library').onclick = showLibrary;
$('openLibrary').onclick = showLibrary;

$('constraints').textContent = 'MP4, WebM или MOV · от 6 секунд до 2 часов · до 1 ГиБ';
$('privacy').textContent = training
  ? 'Учебный режим. Имитируем обработку на примере. Файл останется на устройстве.'
  : 'Загружайте видео с разрешением на обработку. Если видео длиннее трёх минут, выберем до 24 моментов по всему фильму. Исходник удаляется после анализа. Сцены доступны только вам в течение 24 часов с загрузки. Выбранные сцены можно отдельно опубликовать в общей ленте.';
let searchVersion=0;
function clearLinks(){
  ++searchVersion;
  $('matches').hidden=true;
  $('linked').hidden=true;
  $('source').value='';
}
$('form').onreset=clearLinks;
const movieName = movie => (movie.ruTitle || movie.title) + (movie.year ? ' (' + movie.year + ')' : '');
function chooseMovie(movie) {
  clearLinks();
  $('source').value=movie.id;
  $('searchMovie').value=movieName(movie);
  $('linked').hidden=false;
  $('linked').textContent='Выбран фильм №'+movie.id+' · '+movie.title;
}
async function openCatalogUpload() {
  if (training || params.get('upload') !== '1' || document.querySelector('dialog[open]')) return;
  $('add').click();
  const id = params.get('movie');
  if (!id) return;
  const version = ++searchVersion;
  const list = $('matches');
  list.hidden=false;
  list.textContent='Ищем фильм в MovieLens…';
  // The user must explicitly clear an unresolved link before starting an unlinked upload.
  $('searchMovie').value='№'+id.slice(0,10);
  try {
    if (!/^[1-9]\d{0,9}$/.test(id)) throw new Error('Некорректный номер фильма.');
    const {items} = await request('/api/movies/saved?ids='+id);
    if (searchVersion !== version) return;
    const movie = items.find(item=>String(item.id)===id);
    if (!movie) throw new Error('Такого фильма нет в MovieLens.');
    chooseMovie(movie);
  } catch (error) {
    if (searchVersion === version) list.textContent=error.message+' Выберите другой фильм или очистите поиск.';
  }
}
$('searchMovie').oninput=async()=>{
  clearLinks();
  const version=searchVersion,q=$('searchMovie').value.trim();
  if(!q)return;
  await sleep(220);
  if(searchVersion!==version)return;
  const list=$('matches');
  try{
    const {items,available}=await request('/api/movies?mode=popular&limit=5&view=cards&q='+encodeURIComponent(q));
    if(searchVersion!==version)return;
    list.hidden=false;
    list.replaceChildren();
    if(!items.length)list.textContent=available?'Совпадений нет. Можно продолжить без привязки.':'Каталог не подключён. Можно продолжить без привязки.';
    for(const movie of items){
      const button=el('button');
      button.type='button';
      button.textContent=movieName(movie)+' · №'+movie.id;
      button.onclick=()=>chooseMovie(movie);
      list.append(button);
    }
  }catch{
    if(searchVersion!==version)return;
    list.hidden=false;
    list.textContent='Каталог временно недоступен. Можно продолжить без привязки.';
  }
};
$('add').onclick = () => {
  $('progress').hidden = true;
  $('form').hidden = false;
  $('formError').hidden = true;
  showDialog('uploader');
};
let transfer;
$('uploader').onclose = () => { uploadToken++; transfer?.abort(); };
$('file').onchange = () => {
  $('fileName').textContent = $('file').files[0]?.name || 'Перетащите видео или выберите файл';
  $('formError').hidden = true;
};
$('drop').ondragover = () => $('drop').classList.add('drag');
$('drop').ondragleave = $('drop').ondrop = () => $('drop').classList.remove('drag');
function uploadError(message) {
  $('form').hidden = false;
  $('progress').hidden = true;
  $('formError').textContent = message;
  $('formError').hidden = false;
}
async function processUpload(submit) {
  const token = ++uploadToken;
  $('progress').hidden = false;
  $('form').hidden = true;
  $('step').textContent = training ? 'Учебный запуск' : 'Готовим видео…';
  $('waiting').textContent = training ? 'Пример без загрузки файла.' : 'После начала анализа можно закрыть окно. Статус доступен в разделе «Мои видео».';
  $('percent').removeAttribute('value');
  const startTime = Date.now();
  $('elapsed').textContent = '00:00';
  const clock = setInterval(() => {
    if (token === uploadToken) $('elapsed').textContent = stamp((Date.now()-startTime)/1000).split('.')[0];
    else clearInterval(clock);
  }, 500);
  try {
    const id = await submit();
    if (training) {
      await sleep(1400);
      if (token === uploadToken) {
        $('uploader').close();
        $('form').reset();
        $('file').onchange();
        selection.clear();
        await start(true);
      }
      return;
    }
    while (token === uploadToken) {
      const info = await request(pathFor(id));
      if (token !== uploadToken) return;
      if (info.status === 'ready') {
        $('uploader').close();
        $('form').reset();
        $('file').onchange();
        await loadProject(info);
        return;
      }
      if (info.status === 'error') throw new Error(info.error || 'Не удалось обработать файл.');
      $('step').textContent = info.status === 'pending' ? 'В очереди на обработку' :
        ({scan:'Ищем моменты по всей длине видео…',select:'Уточняем границы и проверяем кадры…',
          export:'Сохраняем фрагменты…'})[info.phase] || 'Анализируем видео и выбираем сцены…';
      if (info.progress > 0) $('percent').value = info.progress;
      await sleep(1500);
    }
  } catch (error) {
    if (token === uploadToken) uploadError(error.message);
  } finally { clearInterval(clock); }
}
// Retry only deterministic writes. A request that lost its acknowledgement
// must not append bytes twice or create a second analysis job.
async function uploadVideo(file) {
  const controller = new AbortController();
  transfer = controller;
  const signal = controller.signal;
  $('waiting').textContent = 'Оставьте окно открытым до конца передачи. Если закрыть его сейчас, загрузка отменится.';
  $('step').textContent = 'Подключаемся…';
  $('percent').value = 0;
  let id, committed = false;
  async function send(url, options, attempts = 1) {
    for (let i = 0; i < attempts; i++) {
      signal.throwIfAborted();
      try {
        return await request(url, {...options, signal: AbortSignal.any([signal, AbortSignal.timeout(120000)])});
      } catch (error) {
        if (signal.aborted || i === attempts - 1 || (error.status && error.status < 500 && error.status !== 409)) throw error;
        $('step').textContent = 'Соединение прервалось. Повторяем передачу…';
        await sleep(300 * (i + 1));
      }
    }
  }
  const json = value => ({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  try {
    const info = await send('/api/uploads', json({name:file.name,size:file.size,title:$('name').value.trim(),
      description:$('description').value.trim(),sourceId:$('source').value.trim()}));
    id = info.id;
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(info.partBytes) || info.partBytes <= 0) {
      id = null;
      throw new Error('Сервер не смог принять файл.');
    }
    const size = n => (n/1024**2).toLocaleString('ru',{maximumFractionDigits:1});
    for (let start = 0; start < file.size; start += info.partBytes) {
      const end = Math.min(start + info.partBytes, file.size);
      $('step').textContent = 'Загружаем видео · ' + size(start) + ' из ' + size(file.size) + ' МиБ';
      const result = await send('/api/uploads/' + id, {method:'PUT',body:file.slice(start,end),
        headers:{'Content-Type':'application/octet-stream','Content-Range':'bytes '+start+'-'+(end-1)+'/'+file.size}}, 3);
      if (result.id !== id || result.offset !== end) throw new Error('Не удалось проверить сохранённую часть.');
      $('percent').value = 100 * end / file.size;
    }
    $('step').textContent = 'Ставим видео в очередь…';
    const job = await send('/api/jobs', json({uploadId:id}), 3);
    committed = true;
    contextPlayer.remember(job.id,file);
    if (!signal.aborted) {
      $('percent').removeAttribute('value');
      $('waiting').textContent = 'Теперь окно можно закрыть. Следите за обработкой в разделе «Мои видео».';
    }
    return job.id;
  } finally {
    if (transfer === controller) transfer = null;
    if (id && !committed) fetch('/api/uploads/' + id, {method:'DELETE',keepalive:true}).catch(()=>{});
  }
}

$('form').onsubmit = event => {
  event.preventDefault();
  const file = $('file').files[0];
  if (!file?.size || !/\.(mp4|webm|mov)$/i.test(file.name))
    return uploadError('Выберите непустой файл MP4, WebM или MOV.');
  if (file.size > 1024**3) return uploadError('Видео больше 1 ГиБ. Выберите файл меньшего размера.');
  if(!training && $('searchMovie').value.trim()&&!$('source').value)
    return uploadError('Выберите фильм в списке или очистите поиск, чтобы продолжить без привязки.');
  processUpload(() => training ? 'demo' : uploadVideo(file));
};

function exportRows(clips = [...selection.values()].sort(byTime)) {
  // IDs are generated by the server. Restrict to safe identifier characters in CSV.
  return clips.map(clip => [
    clip.id.replace(/[^a-z0-9_]/gi,''), clip.start.toFixed(3), clip.end.toFixed(3), points(clip.score)
  ]);
}
function downloadCsv(clips, suffix = '') {
  const lines = ['clip_id,start_sec,end_sec,score_100', ...exportRows(clips).map(row => row.join(','))];
  const url = URL.createObjectURL(new Blob([lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link = el('a');
  link.href = url;
  link.download = 'cinatra-' + job.id + suffix + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
$('repeat').onclick = () => downloadCsv();
$('save').onclick = () => {
  if (!selection.size) return;
  $('rows').replaceChildren();
  for (const row of exportRows()) {
    const tr = $('rows').insertRow();
    for (const value of row) tr.insertCell().textContent = value;
  }
  $('outcome').textContent = selection.size === 3 ? 'Все три сцены выбраны.' : 'Выбрано сцен · ' + selection.size;
  $('survey').hidden = training;
  $('survey').open = false;
  downloadCsv();
  showDialog('exported');
};
$('feedback').onsubmit = async event => {
  event.preventDefault();
  if (training) return;
  const form = new FormData(event.target);
  const id = job.id;
  $('send').disabled = true;
  try {
    await eventQueue;
    await post('/api/feedback', {jobId:id,difficulty:form.get('difficulty'),comment:form.get('comment').trim()});
    if (job.id === id) {
      $('feedback').hidden = true;
      $('feedbackStatus').textContent = 'Спасибо! Команда получила ваш отзыв.';
    }
  } catch (error) { $('feedbackStatus').textContent = error.message; }
  finally {
    if (job.id === id) $('feedbackStatus').hidden = false;
    $('send').disabled = false;
  }
};
start().then(openCatalogUpload);
