import {randomBytes} from 'node:crypto';

export const MAX_PAGE=48,MAX_EXCLUSIONS=4096;
const expired=()=>Object.assign(new Error('Срок действия страницы истёк. Обновите ленту.'),{status:410});
const invalid=()=>Object.assign(new Error('Укажите размер страницы от 1 до 48.'),{status:400});
const failed=()=>Object.assign(new Error('Не удалось собрать страницу ленты.'),{status:503});

// Each opaque cursor denotes an immutable set, not a mutable position. A failed
// request or a retry can never advance it. No media, rankings or grants are cached.
export function createFeedPages({clock=Date.now,ttlMs=15*60*1000,capacity=512,perOwner=32,idBudget=65536}={}){
  const cursors=new Map();
  let stored=0;
  function drop(key){
    const entry=cursors.get(key);
    if(!entry)return;
    clearTimeout(entry.timer);
    stored-=entry.seen.size;
    cursors.delete(key);
  }
  function save(owner,scope,seen){
    if(seen.size>MAX_EXCLUSIONS||seen.size>idBudget)throw expired();
    const same=[];
    for(const [key,entry] of cursors)if(entry.owner===owner)same.push(key);
    if(same.length>=perOwner)drop(same[0]);
    while(cursors.size&&(cursors.size>=capacity||stored+seen.size>idBudget))drop(cursors.keys().next().value);
    const key=randomBytes(24).toString('base64url');
    const timer=setTimeout(()=>drop(key),ttlMs).unref();
    cursors.set(key,{owner,scope,seen,expires:clock()+ttlMs,timer});
    stored+=seen.size;
    return key;
  }
  return async function paginate(owner,scope,params,read,collection=null){
    const partition=JSON.stringify([scope,collection]);
    if(!params.has('limit')&&!params.has('cursor'))return read();
    const cursor=params.get('cursor');
    let seen=new Set();
    if(cursor!==null){
      const prior=cursors.get(cursor);
      if(params.getAll('cursor').length!==1||!prior||prior.owner!==owner||prior.scope!==partition)throw expired();
      if(prior.expires<=clock()){drop(cursor);throw expired()}
      seen=new Set(prior.seen);
    }
    const raw=params.get('limit');
    if(params.getAll('limit').length!==1||!/^\d{1,2}$/.test(raw)||raw.startsWith('0')||Number(raw)>MAX_PAGE)throw invalid();
    const limit=Number(raw);
    const result=await read({limit,excludedIds:[...seen]});
    const {page,clips}=result;
    if(!Number.isSafeInteger(page?.total)||page.total<clips.length||clips.length>limit||
       typeof page.hasMore!=='boolean'||(page.hasMore&&(clips.length!==limit||page.total<=limit)))throw failed();
    for(const clip of clips){
      const id=clip.jobId+':'+clip.id;
      if(seen.has(id)||(scope!==null&&clip.jobId!==scope))throw failed();
      seen.add(id);
    }
    const nextCursor=page.hasMore?save(owner,partition,seen):null;
    return {...result,page:{nextCursor,total:page.total}};
  };
}
