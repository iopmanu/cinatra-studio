import {releaseLink,siteName} from './release.js';
const $ = id => document.getElementById(id);
const dialog = document.querySelector('dialog');
const video = dialog.querySelector('video');
const input = $('description');
const prompts = [...$('prompts').querySelectorAll('button')];
const defaultQuery = prompts[0].textContent;
let previous = defaultQuery, episodes = true, active, selected, retry;
const digits = n => String(n).padStart(2,'0');
function stamp(time) {
  const seconds = Math.max(0,Math.floor(time));
  const hours = Math.floor(seconds/3600);
  return (hours ? hours + ':' : '') + digits(Math.floor(seconds/60)%60) + ':' + digits(seconds%60);
}
function position(item) {
  return stamp(item.sourceStartSec+item.start)+'–'+stamp(item.sourceStartSec+item.end);
}
const plural = new Intl.PluralRules('ru');
function count(n) {
  const word = plural.select(n) === 'one' ? 'сцены' : 'сцен';
  return n.toLocaleString('ru-RU')+' '+word;
}
function studio(item) {
  return '/?' + new URLSearchParams({job:item.jobId,clip:item.id});
}
function preview(item) {
  selected = item;
  $('movie').textContent = item.jobTitle;
  $('detail').textContent = item.title+' · '+position(item);
  $('credit').textContent = item.credit || '';
  $('edit').hidden = !item.editable;
  if (item.editable) $('edit').href = studio(item);
  else $('edit').removeAttribute('href');
  $('unavailable').hidden = true;
  video.poster = item.poster;
  video.muted = true;
  video.src = item.src;
  dialog.showModal();
}
function close() {
  selected = null;
  video.pause();
  video.removeAttribute('src');
  video.removeAttribute('poster');
  video.load();
}
dialog.onclose = close;
$('close').onclick = () => dialog.close();
$('similar').onclick = () => similar(selected);
video.onerror = () => { if (dialog.open && video.hasAttribute('src')) $('unavailable').hidden = false; };
document.addEventListener('visibilitychange', () => { if (document.hidden) video.pause(); });

function result(item) {
  const card = $('result').content.firstElementChild.cloneNode(true);
  const get = tag => card.querySelector(tag);
  card.dataset.job = item.jobId;
  card.dataset.clip = item.id;
  get('.preview').onclick = () => preview(item);
  get('img').src = item.poster;
  get('.duration').textContent = stamp(Math.round(item.end-item.start));
  get('strong').textContent = item.jobTitle;
  get('small').textContent = position(item)+' · '+item.title;
  get('small').title = item.sourceStartSec ? 'В эпизоде '+stamp(item.start)+'–'+stamp(item.end) : item.title;
  get('.similar').setAttribute('aria-label','Похожие сцены · '+item.jobTitle);
  get('.similar').onclick = () => similar(item);
  return card;
}
function similar(item) {
  if (dialog.open) dialog.close();
  const like = {jobId:item.jobId, id:item.id};
  history.replaceState(null,'','/find.html?'+new URLSearchParams({like:item.jobId,clip:item.id}));
  run({like}, item.jobTitle);
  window.scrollTo(0,0);
}
const examples = {
  local: prompts.map(p=>p.textContent),
  cinema: ['Матрица','Красная таблетка','Космический сигнал','Интерстеллар','Полёт дракона'],
};
let scope = 'local', nextPage, reference;
function changeScope(key, reuse = true, initial, seed) {
  if (dialog.open) dialog.close();
  const sample = examples[scope].includes(input.value);
  const value = initial || (reuse && !sample && input.value.trim().length >= 2 ? input.value : examples[key][0]);
  scope = key;
  const isCinema = key === 'cinema';
  for (const name of ['cinema','local']) $(name).setAttribute('aria-pressed',String(name === scope));
  $('results').hidden = $('note').hidden = isCinema;
  $('directory').hidden = $('rules').hidden = $('publicNote').hidden = !isCinema;
  $('moreScenes').hidden = true;
  $('sources').textContent = isCinema ? 'Все сцены' : 'Все эпизоды';
  input.placeholder = isCinema ? 'Название фильма или сцены' : 'Что происходит в кадре?';
  prompts.forEach((btn,i) => { btn.textContent=examples[key][i]; });
  $('prompts').scrollLeft = 0;
  if (seed) {
    input.value='';
    previous=examples.cinema[0];
    return directory('', null, seed);
  }
  byText(value);
}
function textElement(tag,style,value) {
  const el=document.createElement(tag);
  el.className=style;
  el.textContent=value;
  return el;
}
function filmLink(a,{movieId,scene,onlyPublisher}) {
  if (onlyPublisher) {
    a.href=releaseLink(scene);
    a.target='_blank';
    a.rel='noopener noreferrer';
    return 'Открыть на '+siteName(scene);
  }
  a.removeAttribute('target');
  a.removeAttribute('rel');
  a.href='/movies/?'+new URLSearchParams({official:1,movie:movieId,scene:scene.videoId});
  return '';
}
function release(entry) {
  const {title,scene,literal}=entry;
  const a = document.createElement('a');
  a.className='release';
  // In grouped mode the user asked for the whole set of scenes. A
  // directory-only title can still open its gallery on this installation.
  const external=filmLink(a,episodes||reference?entry:{...entry,onlyPublisher:false});
  const basis=literal?'По словам':'По смыслу';
  a.append(textElement('span','film',title),textElement('span',literal?'basis exact':'basis',basis),
    textElement('strong','',scene.name||scene.caption||scene.title),
    textElement('small','',[scene.seconds&&stamp(scene.seconds),scene.studio].filter(Boolean).join(' · ')),
    document.querySelector('#search button svg').cloneNode(true));
  if (external) {
    a.querySelector('svg').remove();
    a.append(textElement('span','publisher',external+' · новая вкладка'));
  }
  if (reference) a.querySelector('.basis').remove();
  return a;
}
async function directory(query, page, seed) {
  const more = $('moreScenes'), grid = $('directory');
  reference=seed;
  const options=seed?{reference:seed}:{query,distinct:!episodes,literalOnly:$('literal').checked};
  const body={...options,limit:8,...page};
  if (active) active.abort();
  const controller = active = new AbortController();
  const timer = setTimeout(() => controller.abort(),20000);
  retry = seed?()=>directory('',null,seed):()=>byText(query);
  $('return').hidden = true;
  $('modes').hidden = $('rules').hidden = $('prompts').hidden = !!seed;
  $('title').textContent=seed?'Похожие сцены':'Поиск сцен';
  $('directory').classList.toggle('related',!!seed);
  for (const button of prompts) button.setAttribute('aria-pressed',String(query === button.textContent));
  $('sources').setAttribute('aria-pressed',String(episodes));
  $('library').setAttribute('aria-pressed',String(!episodes));
  if (!page) {
    $('results').replaceChildren();
    grid.replaceChildren();
    more.hidden=true;
    nextPage=null;
    clearAnchor();
    $('heading').textContent=seed?'В других фильмах':'Сцены из кино';
    $('status').textContent=seed?'Сравниваем описания сцен…':'Ищем по названиям и описаниям…';
  }
  more.disabled=true;
  $('empty').hidden=true;
  grid.setAttribute('aria-busy','true');
  try {
    const response=await fetch('/api/search/directory',{
      method:'POST',cache:'no-store',signal:controller.signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    });
    const data=await response.json();
    if (active!==controller) return;
    if (!response.ok) throw new Error(data.error || 'Поиск временно недоступен.');
    const rows=data.items.map(release);
    grid.append(...rows);
    if (page && rows.length) rows[0].focus();
    const fmt = n=>n.toLocaleString('ru-RU');
    const suffix=(!data.dense&&!body.literalOnly?' · Сейчас доступен только поиск по словам':'');
    if (seed) {
      const {title,scene}=data.anchor;
      $('referenceTitle').textContent=title+' · '+(scene.name||scene.caption||scene.title);
      const external=filmLink($('anchor'),data.anchor);
      $('anchorTarget').textContent=external||'К фильму';
      $('anchorTarget').nextElementSibling.hidden=!!external;
      $('anchor').hidden=false;
    }
    $('heading').textContent=(seed?'В других фильмах':episodes?'Сцены':'Фильмы')+' · '+fmt(data.total);
    $('status').textContent=seed?'До 24 сцен, по одной из фильма. Сравниваем описания, учитываем жанры и оценки зрителей.':
      'В базе '+fmt(data.scope.movies)+' фильмов и '+fmt(data.scope.scenes)+' сцен'+suffix;
    more.hidden=!data.more;
    nextPage=data.more?{offset:data.offset+rows.length,token:data.token}:null;
    if (!rows.length) {
      $('empty').hidden=false;
      $('reason').textContent=seed?'Близких сцен пока нет. Попробуйте поиск по описанию.':body.literalOnly
        ? 'По этим словам сцен нет. Снимите галочку или попробуйте другое название.'
        : 'Сцен не найдено. Попробуйте название фильма или опишите действие иначе.';
    }
  } catch (error) {
    if (active!==controller) return;
    nextPage=null;
    more.hidden=true;
    grid.replaceChildren();
    clearAnchor();
    $('heading').textContent=seed?'В других фильмах':'Сцены из кино';
    $('status').textContent='';
    $('empty').hidden=false;
    $('reason').textContent=controller.signal.aborted || error instanceof TypeError || error instanceof SyntaxError
      ? 'Поиск не отвечает. Проверьте подключение и повторите.' : error.message;
  } finally {
    clearTimeout(timer);
    if (active===controller) {
      grid.setAttribute('aria-busy','false');
      more.disabled=false;
      active=null;
    }
  }
}
function clearAnchor() {
  $('anchor').hidden=true;
  $('anchor').removeAttribute('href');
  $('referenceTitle').textContent='';
}
$('local').onclick=() => changeScope('local');
$('cinema').onclick=() => changeScope('cinema');
$('literal').onchange=() => byText(input.value.trim().length>=2?input.value:previous);
$('moreScenes').onclick=() => { if(nextPage&&!active) directory(previous,nextPage,reference); };

function byText(value) {
  const query = value.trim();
  if (query.length < 2) { input.focus(); return; }
  clearAnchor();
  reference=undefined;
  $('title').textContent='Поиск сцен';
  $('prompts').hidden=false;
  input.value = previous = query;
  if (scope === 'cinema') {
    history.replaceState(null,'','/find.html?scope=cinema');
    return directory(query);
  }
  history.replaceState(null,'','/find.html');
  run({query,episodes});
}
async function run(body, title) {
  const visual = !!body.like;
  if (active) active.abort();
  const controller = active = new AbortController();
  retry = () => run(body,title);
  const timeout = setTimeout(() => controller.abort(),20000);
  for (const button of prompts) button.setAttribute('aria-pressed', String(body.query === button.textContent));
  if (visual) input.value = '';
  $('return').hidden = !visual;
  $('modes').hidden = visual;
  $('sources').setAttribute('aria-pressed',String(episodes));
  $('library').setAttribute('aria-pressed',String(!episodes));
  $('heading').textContent = visual ? (title ? 'Похожие кадры · '+title : 'Похожие кадры') : 'По описанию';
  $('status').textContent = 'Сравниваем кадры…';
  $('empty').hidden = true;
  $('results').replaceChildren();
  $('results').setAttribute('aria-busy','true');
  try {
    const response = await fetch('/api/search', {
      method:'POST', cache:'no-store', signal:controller.signal,
      headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    });
    const data = await response.json();
    if (active !== controller) return;
    if (!response.ok) throw new Error(data.error || 'Поиск временно недоступен.');
    if (!data.items.length) throw new Error(visual ?
      'Новых похожих сцен в других фильмах пока нет.' : 'Пока нет доступных сцен для поиска.');
    $('results').replaceChildren(...data.items.map(result));
    const scope = visual ? 'Другие фильмы без недавних показов'
      : episodes ? 'По одной сцене из каждого эпизода' : 'По одной сцене из каждого фильма';
    $('status').textContent = 'Выбрано '+data.items.length+' из '+count(data.scenes)+' · '+scope;
  } catch (error) {
    if (active !== controller) return;
    $('status').textContent = '';
    $('empty').hidden = false;
    $('reason').textContent = controller.signal.aborted || error instanceof TypeError || error instanceof SyntaxError
      ? 'Поиск не отвечает. Проверьте подключение и повторите.' : error.message;
  } finally {
    clearTimeout(timeout);
    if (active === controller) {
      $('results').setAttribute('aria-busy','false');
      active = null;
    }
  }
}
$('again').onclick = () => retry();
$('return').onclick = () => byText(previous);
$('search').onsubmit = event => { event.preventDefault(); byText(input.value); };
for (const button of prompts) button.onclick = () => byText(button.textContent);
for (const id of ['sources','library']) $(id).onclick = () => {
  episodes = id === 'sources';
  byText(input.value.trim().length >= 2 ? input.value : previous);
};
const params = new URLSearchParams(location.search);
if (params.has('like')) run({like:{jobId:params.get('like'),id:params.get('clip')}});
else if (params.get('scope') === 'cinema') {
  // Accept an explicit handoff from title search. byText removes the
  // fragment before searching, so the phrase never goes into GET logs.
  const q = new URLSearchParams(location.hash.slice(1)).get('q')?.trim() || '';
  changeScope('cinema', false, q.length>=2 && q.length<=90 && /[\p{L}\p{N}]/u.test(q) ? q : '',params.get('reference'));
}
else byText(defaultQuery);
let pendingRefresh=false;
const changes=typeof BroadcastChannel==='function'?new BroadcastChannel('cinatra:feed:change'):null;
changes?.addEventListener('message', () => {
  if (document.hidden) pendingRefresh=true;
  else retry();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pendingRefresh) { pendingRefresh=false; retry(); }
});
// Recheck visibility after restoring a page from the back/forward cache.
window.addEventListener('pageshow', e => { if (e.persisted) { if (dialog.open) dialog.close(); retry(); } });
