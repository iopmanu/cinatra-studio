// Optional film suggestions are not feed slots. They have independent paging,
// impressions and a link to the catalog. No player or thumbnail is requested.
import {decorate} from '../movies/covers.js';
import {movieActivity,movieExposure} from './movie-activity.js';

const plural=new Intl.PluralRules('ru');
const scenes=n=>n+' '+({one:'сцена',few:'сцены',many:'сцен'})[plural.select(n)];
const element=(type,cls,text)=>{
  const el=document.createElement(type);
  el.className=cls;
  if(text)el.textContent=text;
  return el;
};
const row=card=>card?.querySelector('.movie-suggestion');

export function movieSuggestions({api,delivery,blocked,hidden,hide}){
  const activity=movieActivity(api);
  let card,request,timer,cursor=null,more=true,paused=false;
  const unavailable=()=>paused||document.hidden||blocked()||!card?.isConnected;
  const observer=movieExposure(delivery,unavailable);
  const assigned=new Map(), used=new Set(), queue=[];
  function draw(target,movie){
    const wrapper=element('aside','movie-suggestion');
    wrapper.dataset.film=movie.id;
    wrapper.dataset.display=movie.display;
    const go=element('a','movie-suggestion-link');
    go.href='/movies/?official=1&movie='+movie.id;
    go.title='Открыть фильм «'+movie.title+'» в каталоге';
    const cover=element('span','movie-motif');
    decorate(cover,movie);
    const text=element('span','movie-label');
    text.append(element('small','','Дальше в ленте · '+scenes(movie.scenes.length)+' у издателя'),
      element('b','',movie.title+(movie.year?' ('+movie.year+')':'')));
    const arrow=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const use=document.createElementNS(arrow.namespaceURI,'use');
    use.setAttribute('href','#arrow');
    arrow.setAttribute('aria-hidden','true');
    arrow.classList.add('to-movie');
    arrow.append(use);
    go.append(cover,text,arrow);
    activity.follow(go,movie);
    const close=element('button','hide-suggestion','Скрыть');
    close.setAttribute('aria-label','Скрыть «'+movie.title+'» на 7 дней');
    close.title=close.getAttribute('aria-label');
    close.onclick=async e=>{
      if(unavailable()||card!==target||close.disabled)return;
      wrapper.hidden=true;
      if(await hide(movie,e.detail===0))wrapper.remove();
      else {wrapper.hidden=false;sync()}
    };
    wrapper.append(go,close);
    target.querySelector('.explanation').append(wrapper);
  }
  async function fetchPage(){
    const controller=request=new AbortController();
    try{
      const params=new URLSearchParams({limit:9,surface:'feed'});
      if(cursor)params.set('cursor',cursor);
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(6500)]);
      const data=await (await api('/api/feed/cinema?'+params,{signal})).json();
      if(request!==controller||controller.signal.aborted)return;
      if(!Array.isArray(data.items)||!data.page)throw Error('Malformed film page');
      for(const movie of data.items){
        if(!movie||!/^\d+$/.test(movie.id)||!/^[-\w]{32}$/.test(movie.display)
            ||typeof movie.title!=='string'||!Array.isArray(movie.scenes)||!movie.scenes.length)continue;
        if(!used.has(movie.id)&&!hidden(movie.id)){
          queue.push(movie);
          used.add(movie.id);
        }
      }
      const next=data.page.nextCursor;
      more=typeof next==='string'&&!!next&&next!==cursor;
      cursor=next;
    }catch{
      // Failure of this optional request must not block local playback or
      // automatically drain the cursor chain if the directory is unavailable.
      if(request===controller)more=false;
    }finally{
      if(request===controller){
        request=null;
        if(queue.length)place();
      }
    }
  }
  function place(){
    if(unavailable()||row(card))return;
    let movie=assigned.get(card);
    if(movie&&hidden(movie.id))return;
    if(!movie){
      if(Number(card.dataset.index)%5!==2)return;
      while(queue.length&&hidden(queue[0].id))queue.shift();
      if(!queue.length){
        if(more&&!request)fetchPage();
        return;
      }
      movie=queue.shift();
      assigned.set(card,movie);
    }
    draw(card,movie);
    observer.sync([row(card)]);
  }
  function sync(){
    clearTimeout(timer);
    const current=row(card);
    if(current&&hidden(current.dataset.film))current.remove();
    observer.sync(current?.isConnected?[current]:[]);
    if(!unavailable()&&!row(card)&&(assigned.has(card)||Number(card.dataset.index)%5===2))
      timer=setTimeout(place,180);
  }
  function activate(next){
    if(next===card&&!paused)return;
    paused=false;
    card=next;
    sync();
  }
  function pause(){
    paused=true;
    request?.abort();
    request=null;
    sync();
  }
  function reset(){
    pause();
    card=null;
    observer.reset();
    cursor=null;
    more=true;
    queue.length=0;
    assigned.clear();
    used.clear();
  }
  function display(id){
    for(const movie of assigned.values())if(movie.id===id)return movie.display;
  }
  function restore(id,replacement){
    for(const [target,movie] of assigned)if(movie.id===id){
      row(target)?.remove();
      if(replacement)movie.display=replacement;
      else assigned.delete(target);
    }
    sync();
  }
  const dialogs=new MutationObserver(sync);
  for(const dialog of document.querySelectorAll('dialog'))dialogs.observe(dialog,{attributeFilter:['open']});
  document.addEventListener('visibilitychange',sync);
  window.addEventListener('pagehide',pause);
  return {activate,pause,sync,reset,display,restore};
}
