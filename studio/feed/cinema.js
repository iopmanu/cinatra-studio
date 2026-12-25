import {categories as tags} from '../genres.js';
import {relatedLink,releaseLink,siteName,validRelease,thumbnail} from '../release.js';
import {decorate} from '/movies/covers.js';
import {createDelivery} from './delivery.js';
import {movieActivity,movieExposure} from './movie-activity.js';

const $ = id => document.getElementById(id);
const plural = new Intl.PluralRules('ru');
const sceneCount = n => number(n) + ' ' + ({one:'сцена',few:'сцены',many:'сцен'})[plural.select(n)];
const node = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text) el.textContent = text;
  return el;
};
function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use = document.createElementNS(svg.namespaceURI,'use');
  svg.setAttribute('aria-hidden','true');
  use.setAttribute('href','#'+id);
  svg.append(use);
  return svg;
}
function button(className,text,click,glyph) {
  const el = node('button',className,text);
  el.type='button';
  if (glyph) el.prepend(icon(glyph));
  el.onclick=click;
  return el;
}

let profile, cursor, active, selectionSize, scope, timer, stale=false, loading=false, saving=false;
const number = n => new Intl.NumberFormat('ru-RU',{useGrouping:'always'}).format(n);
let scene=0, films=[], hidden=[], signals=0;
let from2020=new URL(location.href).searchParams.get('since')==='2020';
$('recent').checked=from2020;
let unrated=new URL(location.href).searchParams.get('unrated')==='1';
$('unrated').checked=unrated;
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cinatra:feed:change') : null;
async function api(path,options={},expected=profile) {
  const headers={...options.headers,'X-Feed-Profile':expected||'current'};
  if (window.self!==window.top) headers['X-Feed-Embed']='1';
  const send=()=>fetch(path,{cache:'no-store',signal:AbortSignal.timeout(15000),...options,headers});
  let res=await send();
  if (res.status===428&&!expected&&!options.method) res=await send();
  if (!res.ok) throw Error(String(res.status));
  profile ||= res.headers.get('x-feed-profile');
  return res;
}
const delivery=createDelivery(api,()=>profile);
const post=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function toast(text,undo) {
  clearTimeout(timer);
  $('toast').hidden=false;
  $('toast').querySelector('span').textContent=text;
  $('undo').hidden=!undo;
  $('undo').onclick=()=>{ $('toast').hidden=true; undo?.(); };
  timer=setTimeout(()=>{ $('toast').hidden=true; },undo?8500:4100);
}

const blocked=()=>$('shelf').open||$('activity').open;
const exposure=movieExposure(delivery,blocked);
const observe=()=>exposure.sync(document.querySelectorAll('[data-display]'));
const activity=movieActivity(api);
let visit=0;
async function showActivity(){
  const request=++visit;
  $('activity').showModal();
  observe();
  $('activity-body').hidden=true;
  $('activity-state').textContent='Считаем ваши действия…';
  try {
    await delivery.flush().catch(()=>{});
    const {cinema:c,feed,missed}=await activity.read();
    if(request!==visit||!$('activity').open)return;
    const value=(id,n)=>$(id).textContent=number(n);
    const ratio=(a,b)=>b?new Intl.NumberFormat('ru-RU',{style:'percent',maximumFractionDigits:1}).format(a/b):'—';
    value('cards-seen',c.cards);
    value('has-choice',c.multiple);
    value('cards-selected',c.selected);
    value('cards-opened',c.opened);
    $('click-rate').textContent=ratio(c.opened,c.cards);
    const insight=c.personalOpens
      ? 'Вы открыли предложенную первой сцену в '+number(c.personalFirst)+' из '+number(c.personalOpens)+' случаев.'
      : c.reordered?'Вы пока не открывали ссылки из персонального списка.':
        'Когда оценки поменяют порядок сцен, здесь появится статистика первого выбора.';
    $('ordered-insight').textContent=insight+(c.originalOpens?
      ' Переходов после возврата к исходному порядку — '+number(c.originalOpens)+'.':'');
    $('from-feed').hidden=!feed.cards;
    $('from-feed').textContent='Карточки кино в ленте · показано '+number(feed.cards)+', открыто '+number(feed.details)+'.';
    $('activity-state').textContent=missed?'Часть действий не удалось учесть.':
      c.cards?'':'Пока нет показов в «Кино». Оставьте карточку на экране на секунду.';
    $('activity-body').hidden=false;
  } catch {
    if(request===visit)$('activity-state').textContent='Не удалось получить статистику. Откройте её ещё раз.';
  }
}
const metadata=movie=>[movie.year,...movie.genres.map(g=>tags[g]).filter(Boolean).slice(0,2)].filter(Boolean).join(' · ');
function thumb(movie,videoId,featured) {
  const wrap=node(featured?'a':'span',featured?'still poster':'still');
  decorate(wrap,movie);
  const caption = featured ? node('span','art-note','Иллюстрация') : null;
  if(caption) wrap.append(caption);
  const image=thumbnail(videoId,true);
  if(!image)return wrap;
  const img=node('img');
  img.alt='';
  img.referrerPolicy='no-referrer';
  if (!featured) img.loading='lazy';
  img.onerror=()=>img.remove();
  img.onload=()=>caption?.remove();
  img.src=image;
  wrap.append(img);
  return wrap;
}
function watchLink(link,video) {
  link.href=releaseLink(video);
  link.target='_blank';
  link.rel='noopener noreferrer';
  link.title=video.title+' · '+video.studio;
}
function choose(movie,focus) {
  activity.record(movie,'details');
  active=movie;scene=0;
  render();
  $('current').scrollIntoView({block:'start'});
  if (focus) $('current').focus({preventScroll:true});
}
const duration=s=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
const subtitle=video=>video.name||video.caption||video.title;
function spotlight(movie) {
  const target=$('current');
  const changed=movie.scenes.every(s=>Number.isInteger(s.plainRank));
  const order=changed&&movie.originalOrder
    ?[...movie.scenes].sort((a,b)=>a.plainRank-b.plainRank):movie.scenes;
  const selected=order[scene];
  target.dataset.movie=movie.id;
  const poster=thumb(movie,selected.videoId,true);
  poster.dataset.display=movie.display;
  watchLink(poster,selected);
  activity.follow(poster,movie,selected);
  poster.setAttribute('aria-label',movie.title+' · открыть сцену '+(scene+1)+' на '+siteName(selected));
  const play=node('span','play'); play.append(icon('play'));
  poster.append(play,node('span','channel',selected.studio),node('span','credit',subtitle(selected)));
  if(selected.seconds)poster.append(node('span','runtime',duration(selected.seconds)));
  const copy=node('div','copy');
  const kicker=node('p','kicker',movie.vote===1?'Вам понравилось':movie.personalized?'По вашему вкусу':'Выбор зрителей');
  const name=node('h2');
  const details=node('a','',movie.title);
  details.href='/movies/?official=1&movie='+movie.id;
  details.title='Карточка фильма в каталоге';
  activity.follow(details,movie);
  name.append(details);
  const info=[metadata(movie),movie.ratingDataset==='ml-32m'?'Оценки MovieLens 32M':''].filter(Boolean);
  copy.append(kicker,name,node('p','metadata',info.join(' · ')),node('p','reason',movie.reason));
  if (order.length>1) {
    const block=node('div','scene-set');
    const header=node('div','row');
    header.append(node('b','',sceneCount(order.length)));
    if(changed) {
      const toggle=button('toggle-order',movie.originalOrder?'По моим оценкам':'Исходный порядок',event=>{
        movie.originalOrder=!movie.originalOrder;
        scene=0;
        spotlight(movie);
        if(event.detail===0)target.querySelector('.toggle-order').focus({preventScroll:true});
        observe();
      });
      header.append(toggle);
    }
    block.append(header);
    if(changed)block.append(node('p','sequence-reason',movie.originalOrder?'Порядок из справочника.':
      'Учитываем названия сцен и жанры отмеченных фильмов.'));
    const picker=node('div','scene-tabs');
    picker.setAttribute('role','group');
    picker.setAttribute('aria-label','Сцены фильма');
    order.forEach((video,i)=>{
      const tab=button('', '',event=>{
        activity.record(movie,'select',video);
        scene=i;
        const scroll=picker.scrollTop;
        spotlight(movie);
        const list=target.querySelector('.scene-tabs');
        const chosen=list.querySelector('[aria-pressed=true]');
        list.scrollTop=scroll;
        if (event.detail===0) chosen.focus({preventScroll:true});
        if (chosen.offsetTop<list.scrollTop)list.scrollTop=chosen.offsetTop;
        if (chosen.offsetTop+chosen.offsetHeight>list.scrollTop+list.clientHeight)
          list.scrollTop=chosen.offsetTop+chosen.offsetHeight-list.clientHeight;
        observe();
      });
      const rank=node('span','ordinal',String(i+1).padStart(2,'0'));
      rank.setAttribute('aria-hidden','true');
      const label=node('span','scene-name',subtitle(video));
      if(changed&&!movie.originalOrder&&video.plainRank>i+1)
        label.append(node('small','shift','Было № '+video.plainRank));
      tab.append(rank,label,node('span','length',video.seconds?duration(video.seconds):''));
      tab.setAttribute('aria-pressed', String(i===scene));
      tab.setAttribute('aria-label','Сцена '+(i+1)+' · '+subtitle(video)+(video.seconds?' · '+duration(video.seconds):''));
      tab.title=video.title;
      picker.append(tab);
    });
    block.append(picker);
    copy.append(block);
  }
  const controls=node('div','controls');
  const external=node('a','primary','Открыть на '+siteName(selected));
  external.append(icon('external'));watchLink(external,selected);
  activity.follow(external,movie,selected);
  const liked=movie.vote===1;
  const like=button('like','Нравится',()=>vote(movie,liked?0:1),'heart');
  like.setAttribute('aria-pressed', String(liked));
  like.title=liked?'Снять оценку':'Учитывать при следующем подборе фильмов и сцен';
  const minus=button('less','Меньше такого',()=>hide(movie),'minus');
  minus.title='Скрыть весь фильм на 7 дней';
  controls.append(external);
  if (selected.related) {
    const similar=node('a','related-scenes','Похожие сцены');
    similar.href=relatedLink(selected.videoId);
    similar.setAttribute('aria-label','Похожие сцены в других фильмах · '+subtitle(selected));
    similar.append(node('span','', '→'));
    controls.append(similar);
    controls.classList.add('with-related');
  }
  controls.append(like,minus);
  copy.append(controls);
  target.replaceChildren(poster,copy);
  target.hidden=false;
}
function rowFor(movie) {
  const tile=button('tile','',event=>choose(movie,event.detail===0));
  tile.dataset.movie=movie.id;
  tile.dataset.display=movie.display;
  const preview=thumb(movie,movie.scenes[0].videoId,false);
  preview.append(node('span','qty',sceneCount(movie.scenes.length)));
  tile.append(preview,node('b','',movie.title),node('small','',metadata(movie)));
  return tile;
}
function drawHidden() {
  const shelves=hidden.filter(f=>f.filmKey.startsWith('movie:'));
  $('hidden').hidden=!shelves.length;
  $('list').replaceChildren(...shelves.map(f=>{
    const row=node('div','row');
    row.append(node('span','',f.title),button('',f.rejected?'Снять «Не моё»':'Вернуть',()=>restore(f.filmKey,null,!!f.rejected)));
    return row;
  }));
  if (!shelves.length && $('shelf').open) $('shelf').close();
}
function breakdown() {
  const list=$('accounting');
  list.replaceChildren();
  function row(label,value,deduct=false) {
    const pair=node('div');
    pair.append(node('dt','',label),node('dd','',(deduct && value ? '−' : '')+number(value)));
    list.append(pair);
  }
  if(scope.catalog>=scope.films && scope.catalog){
    row('Фильмов в каталоге',scope.catalog);
    row('Без ссылок на сцены',scope.catalog-scope.films,true);
  }
  row('Фильмов со ссылками',scope.films);
  row('Скрыты на 7 дней',scope.hidden,true);
  if(unrated)row('С вашими оценками',scope.rated||0,true);
  row('Уже показывали за 24 часа',scope.seen,true);
  const remaining=scope.films-scope.hidden-scope.seen-(scope.rated||0)-selectionSize;
  if(scope.period)row('Вне выбранного периода',scope.period.excluded,true);
  else if(remaining>0)row('Недоступны в каталоге',remaining,true);
  row('В этой подборке',selectionSize);
  $('inventory').textContent='Доступно по ссылке · '+sceneCount(scope.scenes)+' на YouTube и Rotten Tomatoes.'+
    (scope.directory?.search?' В поиске сцен есть и другие фильмы, всего '+number(scope.directory.films)+'.':'');
  $('extra').hidden=!scope.directory?.search;
}
function render() {
  $('summary').textContent=signals?'Подборка по вашим оценкам и просмотрам. Выберите сцену.':'Отмечайте фильмы сердцем, чтобы настроить подборку.';
  $('current').hidden=!active;
  if (active) spotlight(active);
  else $('current').replaceChildren();
  const rest=films.filter(m=>m!==active);
  $('grid').replaceChildren(...rest.map(rowFor));
  $('count').textContent=number(films.length)+' из '+number(selectionSize);
  $('coverage').hidden=!scope;
  if (scope) {
    $('all-films').firstElementChild.textContent=scope.catalog?'Все фильмы · '+number(scope.catalog):'Все фильмы';
    const caption='Фильмы со сценами · '+number(scope.films);
    $('with-scenes').firstElementChild.textContent=caption;
    $('with-scenes').setAttribute('aria-label',caption+'. Найти фильм с официальными сценами');
    $('available').textContent='В подборке · '+number(selectionSize);
    $('available').title='Какие фильмы вошли в подборку';
    breakdown();
  }
  $('more').hidden=!cursor;
  $('suggestions').hidden=!rest.length&&!cursor;
  $('status').textContent=active?'':cursor?'Нажмите «Ещё фильмы», чтобы продолжить.':
    from2020 && scope?.recent===0
    ?'В каталоге нет фильмов со ссылками с 2020 года. Снимите фильтр'+(scope.directory?.search?' или откройте поиск сцен.':'.')
    :from2020
    ?'Среди фильмов с 2020 года пока нет новых карточек. Снимите фильтр, чтобы увидеть другие годы.'
    :unrated&&scope?.rated
    ?'Других фильмов пока нет. Снимите фильтр «Без моих оценок», чтобы вернуть отмеченные фильмы.'
    :scope?.hidden && !scope?.seen ?'Все оставшиеся фильмы скрыты. Откройте «Скрытые», чтобы вернуть фильм.':
    'Свежие фильмы закончились. Через 24 часа просмотренные карточки вернутся в подборку.';
  drawHidden();
  observe();
}
async function load(append=false,filter=unrated,period=from2020) {
  if (loading||saving) return;
  loading=true;
  $('recent').disabled=$('unrated').disabled=$('reload').disabled=$('more').disabled=true;
  try {
    await delivery.flush();
    const url='/api/feed/cinema?limit=9'+(filter?'&unrated=1':'')+(period?'&since=2020':'')+(append&&cursor?'&cursor='+encodeURIComponent(cursor):'');
    const result=await (await api(url)).json();
    if (!Array.isArray(result.items)||!result.page||!result.items.every(m=>
      /^[1-9]\d*$/.test(m.id)&&m.scenes?.length&&m.scenes.every(validRelease))) throw Error('Bad page');
    if(filter!==Number.isInteger(result.scope?.rated))throw Error('Bad filter');
    if (period!==(result.scope?.period?.since===2020))throw Error('Bad period');
    if (filter!==unrated||period!==from2020) {
      unrated=filter;
      from2020=period;
      const address=new URL(location.href);
      if (from2020) address.searchParams.set('since','2020');
      else address.searchParams.delete('since');
      if (unrated) address.searchParams.set('unrated','1');
      else address.searchParams.delete('unrated');
      history.replaceState(null,'',address);
    }
    hidden=result.hiddenFilms;
    const blocked=new Set(hidden.map(m=>m.filmKey));
    const prior=append?films.filter(m=>!blocked.has('movie:'+m.id)):[];
    const known=new Set(prior.map(m=>m.id));
    films=[...prior,...result.items.filter(m=>!known.has(m.id))];
    if (!append)exposure.reset();
    if (!append||!films.includes(active)) {active=films[0];scene=0}
    signals=result.profileSize;
    selectionSize=result.page.total;
    scope=result.scope;
    cursor=result.page.nextCursor;
    render();
    if (!append) window.scrollTo(0,0);
  } catch(error) {
    $('summary').textContent='Список фильмов временно недоступен.';
    $('status').textContent=error.message==='410'?'Страница устарела. Обновите подборку.':'Попробуйте обновить подборку или открыть каталог.';
  } finally {
    loading=false;
    $('unrated').checked=unrated;
    $('recent').checked=from2020;
    $('recent').disabled=$('unrated').disabled=$('reload').disabled=$('more').disabled=false;
    sync();
  }
}
async function change(action) {
  if (saving||loading) return;
  saving=true;
  $('recent').disabled=$('unrated').disabled=true;
  try { await action();channel?.postMessage(profile); }
  catch { toast('Не удалось сохранить изменение. Попробуйте ещё раз.'); }
  finally { saving=false;$('recent').disabled=$('unrated').disabled=false;sync(); }
}
function vote(movie,weight) {
  return change(async()=>{
    await post('/api/movies/signals',{id:movie.id,weight});
    const old=movie.vote;
    movie.vote=weight;
    signals=Math.max(0,signals+Number(Boolean(weight))-Number(Boolean(old)));
    render();
    toast(weight?(unrated?'При обновлении скроем этот фильм':'Учтём при следующем обновлении'):'Оценка снята',()=>vote(movie,old));
  });
}
function hide(movie) {
  return change(async()=>{
    if(!await delivery.hideMovie(movie.id)) throw Error('Not saved');
    films=films.filter(m=>m!==movie);
    hidden.unshift({filmKey:'movie:'+movie.id,title:movie.title});
    active=films[0];scene=0;
    selectionSize--;
    if(scope)scope.hidden++;
    render();
    toast('Все сцены фильма скрыты на 7 дней',()=>restore('movie:'+movie.id,movie));
  });
}
async function restore(key,movie,clearRating=false) {
  if (saving||loading) return;
  let saved=false;
  await change(async()=>{
    const {display}=await (await post('/api/feed/restore',{filmKey:key,...(clearRating?{clearRating}:{}),showCard:!!movie,previousDisplay:movie?.display})).json();
    if (movie&&!display) movie=null; // Another tab restored it. Refresh instead of using an expired receipt.
    if (movie) movie.display=display;
    hidden=hidden.filter(h=>h.filmKey!==key);
    saved=true;
    drawHidden();
    if (movie) {
      films.unshift(movie);
      active=movie;scene=0;selectionSize++;
      if(scope)scope.hidden--;
      render();
    } else $('shelf').close();
  });
  if (saved&&!movie) {await load();toast('Фильм снова доступен в подборке.')}
}
function sync() {
  if (stale&&!document.hidden&&!loading&&!saving&&!blocked()) { stale=false;load(); }
}
$('activity-open').onclick=showActivity;
$('activity').onclose=()=>{visit++;observe();sync()};
$('hidden').onclick=()=>{ $('shelf').showModal();observe() };
$('shelf').onclose=()=>{ observe();sync() };
$('more').onclick=()=>load(true);
$('reload').onclick=()=>load();
$('unrated').onchange=()=>load(false,$('unrated').checked);
$('recent').onchange=()=>load(false,unrated,$('recent').checked);
window.addEventListener('pageshow',e=>{if(e.persisted)load()});
channel?.addEventListener('message',e=>{if(profile&&e.data===profile){stale=true;sync()}});
document.addEventListener('visibilitychange',()=>{observe();sync()});
load();
