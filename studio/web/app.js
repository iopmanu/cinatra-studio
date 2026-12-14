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
  return pad(Math.floor(tenths / 600)) + ':' + pad(Math.floor(tenths / 10) % 60) + '.' + tenths % 10;
};
const range = clip => stamp(clip.start) + '–' + stamp(clip.end);
const points = x => Number.isFinite(x) ? Math.round(x * 100) : '—';
const pathFor = id => '/api/jobs/' + encodeURIComponent(id);
const byTime = (a, b) => a.start - b.start || a.id.localeCompare(b.id);
const ordered = () => sorting === 'time' ? [...data.clips].sort(byTime) : data.clips;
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
  if (!response.ok) throw new Error(result.error || 'Не удалось выполнить запрос.');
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
function drawSelection() {
  const count = selection.size;
  $('count').textContent = count ? 'Выбрано сцен · ' + count : 'Подборка';
  $('hint').textContent = count ? 'Таймкоды для монтажа' : 'Выберите три сцены кнопкой «+»';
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
  $('interval').textContent = range(clip) + ' · ' + (clip.end - clip.start).toFixed(1) + ' с';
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
function order(key) {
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
  $('total').textContent = data.clips.length;
  $('credit').hidden = !job.demo;
  $('vertical').hidden = training;
  $('vertical').href = '/feed/?job=' + encodeURIComponent(job.id);
  $('library').hidden = training;
  $('personal').hidden = $('rerank').hidden = $('history').hidden = !personal;
  $('sorting').hidden = personal;
  pressed($('editor'), !personal);
  pressed($('feed'), personal);
  let notice = '';
  if (training) notice = 'Здесь показаны готовые результаты для примера. Новые файлы и действия не отправляются на сервер.';
  if (personal) notice = data.historyCount
    ? 'Порядок учитывает ваши просмотры и выбор. Обновите ленту после просмотра, чтобы увидеть изменения.'
    : 'Откройте несколько сцен и обновите ленту. Сервис учитывает просмотры и выбор за последние семь дней.';
  $('notice').textContent = notice;
  $('notice').hidden = !notice;
  drawTimeline();
  order('rank');
}

async function loadProject(nextJob, nextMode = 'editor') {
  const token = ++loadToken;
  $('loading').hidden = Boolean(job);
  $('failure').hidden = true;
  try {
    if (nextMode === 'feed') await eventQueue;
    const result = await request(pathFor(nextJob.id) + '/clips?mode=' + nextMode);
    if (loadToken !== token) return;
    if (!result?.clips?.length) throw new Error('Сцен пока нет. Выберите другое видео или откройте пример.');
    if (job?.id !== nextJob.id) {
      selection.clear();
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
async function start(useDemo = false) {
  $('failure').hidden = true;
  $('loading').hidden = false;
  try {
    const {jobs} = await request('/api/jobs');
    const requested = useDemo || training ? 'demo' : new URLSearchParams(location.search).get('job');
    const chosen = jobs.find(item => item.id === requested && item.status === 'ready')
      || jobs.find(item => item.demo) || jobs.find(item => item.status === 'ready');
    $('back').hidden = !jobs.some(item => item.demo);
    if (!chosen) {
      return jobs.length
        ? failure('Статус обработки и удаление файлов доступны в разделе «Мои видео».','Пока нет готовых сцен')
        : failure('Нажмите «Загрузить видео» и выберите ролик от 6 секунд до 3 минут.','Откройте первое видео');
    }
    await loadProject(chosen);
  } catch (error) { failure(error.message); }
}
$('back').onclick = () => start(true);
$('retry').onclick = () => start();
$('feed').hidden = training;
$('feed').onclick = () => { if (job) loadProject(job,'feed'); };
$('editor').onclick = () => { if (job) loadProject(job); };
$('rerank').onclick = () => loadProject(job,'feed');
$('history').onclick = () => confirmAction(
  'Сбросить историю?', 'Сервис удалит ваши события за последние семь дней для всех видео. Подборка останется на экране.', 'Сбросить',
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
    $('jobs').replaceChildren();
    if (!jobs.length) $('jobs').textContent = 'Здесь появятся ваши загрузки.';
    for (const item of jobs) {
      const row = el('div','job');
      const open = el('button','open');
      const status = {
        ready: (item.demo ? 'Пример · ' : '') + stamp(item.duration).split('.')[0],
        pending:'В очереди', processing:'Идёт анализ', error:item.error
      };
      open.append(el('b','',item.title), el('small','',status[item.status]));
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

$('constraints').textContent = 'MP4, WebM или MOV · 6–180 секунд · до 80 МБ';
$('privacy').textContent = training
  ? 'Учебный режим. Имитируем обработку на примере. Файл останется на устройстве.'
  : 'Загружайте только видео, на обработку которого есть разрешение. Анализ выполняется на сервере CINATRA. Исходник удаляется после анализа, клипы доступны 24 часа. При первом запуске дождитесь загрузки модели.';
$('add').onclick = () => {
  $('progress').hidden = true;
  $('form').hidden = false;
  $('formError').hidden = true;
  showDialog('uploader');
};
$('uploader').onclose = () => { uploadToken++; };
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
      $('step').textContent = info.status === 'pending' ? 'В очереди на обработку' : 'Анализируем видео и выбираем сцены…';
      if (info.progress > 0) $('percent').value = info.progress;
      await sleep(1500);
    }
  } catch (error) {
    if (token === uploadToken) uploadError(error.message);
  } finally { clearInterval(clock); }
}
$('form').onsubmit = event => {
  event.preventDefault();
  const file = $('file').files[0];
  if (!file?.size || !/\.(mp4|webm|mov)$/i.test(file.name))
    return uploadError('Выберите непустой файл MP4, WebM или MOV.');
  if (file.size > 80*1024*1024) return uploadError('Размер файла превышает 80 МБ.');
  const body = new FormData();
  body.append('video',file);
  body.append('title',$('name').value.trim());
  body.append('description',$('description').value.trim());
  body.append('sourceId',$('source').value.trim());
  processUpload(async () => training ? 'demo' : (await request('/api/jobs',{method:'POST',body})).id);
};

function exportRows() {
  // IDs are generated by the server. Restrict to safe identifier characters in CSV.
  return [...selection.values()].sort(byTime).map(clip => [
    clip.id.replace(/[^a-z0-9_]/gi,''), clip.start.toFixed(3), clip.end.toFixed(3), points(clip.score)
  ]);
}
function downloadCsv() {
  const lines = ['clip_id,start_sec,end_sec,score_100', ...exportRows().map(row => row.join(','))];
  const url = URL.createObjectURL(new Blob([lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link = el('a');
  link.href = url;
  link.download = 'cinatra-' + job.id + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
$('repeat').onclick = downloadCsv;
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
start();
