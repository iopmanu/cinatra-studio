// Only confirmed visible surfaces contribute a passive impression. The same
// display can move between the grid and the detail panel without double counting.
export function movieExposure(delivery, blocked) {
  const visible=new Set(), shown=new Set(), timers=new Map();
  const paused=()=>document.hidden||blocked();
  const observer=new IntersectionObserver(rows=>{
    for (const {target,intersectionRatio} of rows) {
      clearTimeout(timers.get(target));
      timers.delete(target);
      const display=target.dataset.display;
      if (paused()||!target.isConnected||!display||intersectionRatio<.58||shown.has(display)) continue;
      if (!visible.has(display)) {
        visible.add(display);
        delivery.visibleMovie(display);
      }
      timers.set(target,setTimeout(()=>{
        timers.delete(target);
        if (paused()||!target.isConnected||display!==target.dataset.display||shown.has(display)) return;
        shown.add(display);
        delivery.showMovie(display);
      },1000));
    }
  },{threshold:[0,.58]});
  function sync(nodes) {
    observer.disconnect();
    observer.takeRecords();
    for (const timeout of timers.values()) clearTimeout(timeout);
    timers.clear();
    if (!paused()) for(const node of nodes) observer.observe(node);
  }
  window.addEventListener('pagehide',()=>sync([]));
  return {sync,reset(){sync([]);visible.clear();shown.clear()}};
}

// Best effort, keepalive on navigation. A failed write never intercepts the
// original link or creates an inferred watch, reaction or publication.
export function movieActivity(api) {
  const pending=new Set();
  let missed=false;
  function record(movie,type,video) {
    const data={display:movie.display,type};
    if (video) Object.assign(data,{videoId:video.videoId,original:!!movie.originalOrder});
    const write=api('/api/feed/cinema/activity',{
      method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},
      body:JSON.stringify(data),signal:AbortSignal.timeout(3500)
    }).catch(()=>{missed=true}).finally(()=>pending.delete(write));
    pending.add(write);
  }
  function follow(link,movie,video) {
    const click=event=>{
      if(event.button===0||event.button===1)record(movie,video?'open':'details',video);
    };
    link.addEventListener('click',click);
    link.addEventListener('auxclick',click);
  }
  async function read() {
    await Promise.allSettled([...pending]);
    const result=await (await api('/api/feed/cinema/activity')).json();
    return {...result,missed};
  }
  return {record,follow,read};
}
