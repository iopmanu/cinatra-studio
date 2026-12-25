import {trackFeed} from './engagement.js';
import {attribution,localMedia} from './media.js';

const get=id=>document.getElementById(id);
function element(tag,text,cls) {
  const item=document.createElement(tag);
  if(text)item.textContent=text;
  if(cls)item.className=cls;
  return item;
}

// Reuse the exact same server-ranked clips, consent rules and display receipts
// as the full-screen player. Fetch near the shelf and stream only on a click.
export function localShelf({api,post,delivery,observe,blocked,icon,duration,changed,closed,hidden}) {
  const box=get('inside'),shelf=get('inside-films'),dialog=get('screen'),content=get('screen-content');
  let revision=0,scheduled=false,job,rows=[],used=new Set(),banned=new Set();
  const shown=new Set();
  function showOnce(receipt) {
    if(!receipt || shown.has(receipt))return;
    shown.add(receipt);
    delivery.show(receipt);
  }
  const player=trackFeed(dialog,()=>dialog.open,body=>api('/api/feed/engagement',{
    method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(3000)
  }),showOnce);
  const visible=new IntersectionObserver(entries=>{
    for(const entry of entries) {
      const receipt=entry.target.dataset.receipt;
      if(!receipt||shown.has(receipt)||entry.intersectionRatio<.6||document.hidden||blocked()||!entry.target.isConnected)continue;
      showOnce(receipt);
    }
  },{threshold:.6});
  function view() {
    visible.disconnect();
    visible.takeRecords();
    if(!document.hidden&&!blocked())for(const row of shelf.children)visible.observe(row);
  }
  function draw() {
    const cards=[];
    const distinct=new Set(used);
    for(const clip of rows) {
      if(distinct.has(clip.filmKey)||banned.has(clip.filmKey)||!localMedia(clip.src)||!localMedia(clip.poster))continue;
      distinct.add(clip.filmKey);
      const button=element('button','','tile');
      const label=clip.title.replace(/^\d+\s*·\s*/,'');
      button.setAttribute('aria-label','Смотреть здесь · '+clip.jobTitle+' · '+label);
      button.dataset.receipt=clip.display||clip.delivery||'';
      button.dataset.key=clip.filmKey;
      const frame=element('span','','still');
      const poster=element('img');
      poster.alt='';poster.loading='lazy';poster.src=localMedia(clip.poster);
      const play=element('span','','play');
      play.append(icon('play'));
      frame.append(poster,play,element('span',duration(Math.round(clip.end-clip.start)),'qty'));
      const name=element('span');
      name.append(element('b',clip.jobTitle),element('small',label));
      button.append(frame,name);
      button.onclick=()=>open(clip,button);
      cards.push(button);
      if(cards.length===4)break;
    }
    shelf.replaceChildren(...cards);
    box.hidden=!cards.length;
    view();
  }
  function drop(key) {
    banned.add(key);
    draw();
  }
  async function fetchClips() {
    if(!scheduled||document.hidden||blocked())return;
    scheduled=false;
    near.disconnect();
    const ticket=revision;
    try {
      const answer=await api('/api/feed?limit=12&collection=modern');
      const data=await answer.json();
      if(ticket!==revision||!Array.isArray(data.clips))return;
      rows=data.clips;
      draw();
    } catch {
      // The primary shelf and its cursor work without the optional collection.
      if(ticket===revision)box.hidden=true;
    }
  }
  const near=new IntersectionObserver(entries=>{
    if(entries.some(e=>e.isIntersecting))fetchClips();
  },{rootMargin:'480px'});
  function sync() {
    view();
    // Closing a modal or returning to a background tab need not cross an
    // intersection threshold. Observe again on each transition to visible.
    near.disconnect();
    if(scheduled && !document.hidden && !blocked())near.observe(get('coverage'));
  }
  function update(enabled,films,append) {
    used=new Set(films.map(m=>'movie:'+m.id));
    if(append){ if(rows.length)draw(); return; }
    revision++;
    near.disconnect();
    rows=[];shown.clear();banned.clear();
    draw();
    scheduled=enabled;
    sync();
  }
  function open(clip,trigger) {
    if(dialog.open||!trigger.isConnected)return;
    const video=element('video'),card=element('div','','screen-card');
    const credit=element('p','','screen-credit');
    attribution(credit,clip);
    video.controls=true;video.playsInline=true;video.preload='none';
    video.poster=localMedia(clip.poster);
    video.setAttribute('aria-label',clip.title);
    const actions=element('div','','screen-actions');
    const like=element('button'),less=element('button','Меньше такого');
    const browse=element('a','Все сцены');
    browse.href='/feed/?'+new URLSearchParams({job:clip.jobId,...(clip.multipart?{film:'1'}:{})});
    const scene=element('p',clip.title+(clip.features?.hasAudio===false?' · Без звука':''));
    const status=element('p','','screen-status');
    status.setAttribute('role','status');
    actions.append(like,less,browse);
    if(!clip.shared){
      const studio=element('a','В Студию');
      studio.href='/?'+new URLSearchParams({job:clip.jobId,clip:clip.id});
      actions.append(studio);
    }
    card.append(video,scene,actions,status,credit);
    content.replaceChildren(card);
    get('screen-title').textContent=clip.jobTitle;
    job=clip;
    dialog.showModal();
    observe();view();
    player.bind(card,clip);
    player.activate(card);
    let started=false,finished=false;
    const record=type=>post('/api/events',{jobId:clip.jobId,clipId:clip.id,type,
      ...(['select','deselect'].includes(type)?{display:clip.display}:{})});
    function refresh() {
      like.textContent=clip.selected?'Нравится ✓':'Нравится';
      like.setAttribute('aria-pressed',String(!!clip.selected));
    }
    refresh();
    like.onclick=async()=>{
      like.disabled=less.disabled=true;
      try {
        await record(clip.selected?'deselect':'select');
        clip.selected=!clip.selected;
        refresh();
        changed();
      }catch{status.textContent='Не удалось сохранить оценку.'}
      finally{like.disabled=less.disabled=false}
    };
    less.onclick=async()=>{
      like.disabled=less.disabled=true;
      try {
        if(!await delivery.hide(clip))throw Error();
        drop(clip.filmKey);
        if(job===clip)dialog.close();
        hidden(clip);changed();
      }catch{status.textContent='Не удалось скрыть фильм. Повторите попытку.'}
      finally{like.disabled=less.disabled=false}
    };
    video.onplaying=()=>{
      if(!dialog.open||job!==clip||document.hidden)return video.pause();
      if(!started){
        started=true;
        record('open').catch(()=>{status.textContent='Не удалось сохранить просмотр.'});
      }
    };
    video.ontimeupdate=video.onended=()=>{
      if(!started||finished||!video.duration||!Number.isFinite(video.duration))return;
      let total=0;
      for(let i=0;i<video.played.length;i++)total+=video.played.end(i)-video.played.start(i);
      if(total>=video.duration*.9){
        finished=true;
        record('finish').catch(()=>{status.textContent='Не удалось сохранить просмотр.'});
      }
    };
    video.onerror=()=>{if(video.hasAttribute('src'))status.textContent='Сцена недоступна. Откройте другой клип.'};
    video.src=localMedia(clip.src);
    video.play().catch(error=>{
      if(error.name!=='AbortError'&&error.name!=='NotAllowedError')status.textContent='Воспроизведение недоступно.';
    });
  }
  get('screen-close').onclick=()=>dialog.close();
  function stop() {
    const video=content.querySelector('video');
    if(!video)return;
    player.activate(null);
    video.pause();
    video.removeAttribute('src');
    video.load();
    content.replaceChildren();
    job=null;
  }
  dialog.onclose=()=>{stop();closed()};
  window.addEventListener('pagehide',()=>{if(dialog.open)dialog.close();stop()});
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)content.querySelector('video')?.pause();
  });
  return {update,drop,sync};
}
