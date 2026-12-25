import {randomBytes} from 'node:crypto';

export const MAX_PAGE=48,MAX_EXCLUSIONS=4096;
const expired=()=>Object.assign(new Error('Срок действия страницы истёк. Обновите ленту.'),{status:410});
const invalid=()=>Object.assign(new Error('Укажите размер страницы от 1 до 48.'),{status:400});
const failed=()=>Object.assign(new Error('Не удалось собрать страницу ленты.'),{status:503});

// Each opaque cursor denotes an immutable set, not a mutable position. A failed
// request or a retry can never advance it. No media, rankings or grants are cached.
export function createFeedPages({clock=Date.now,ttlMs=15*60*1000,capacity=512,perOwner=32,idBudget=262144}={}){
  const cursors=new Map();
  let stored=0;
  // A cursor holds just the IDs added on this page and a pointer to its
  // immutable prefix. Retrying a cursor may fork the chain. Charge a prefix
  // exactly once while it is reachable, even if its own token expires.
  function retain(node){
    while(node&&node.refs++===0){
      stored+=node.ids.length;
      node=node.parent;
    }
  }
  function drop(key){
    const entry=cursors.get(key);
    if(!entry)return;
    clearTimeout(entry.timer);
    cursors.delete(key);
    let node=entry.tail;
    while(node&&--node.refs===0){
      stored-=node.ids.length;
      node=node.parent;
    }
  }
  function save(owner,scope,parent,ids,size){
    if(size>MAX_EXCLUSIONS||size>idBudget)throw expired();
    const tail={parent,ids,refs:0};
    retain(tail);
    const same=[];
    for(const [key,entry] of cursors)if(entry.owner===owner)same.push(key);
    if(same.length>=perOwner)drop(same[0]);
    while(cursors.size&&(cursors.size>=capacity||stored>idBudget))drop(cursors.keys().next().value);
    const key=randomBytes(24).toString('base64url');
    const timer=setTimeout(()=>drop(key),ttlMs).unref();
    cursors.set(key,{owner,scope,tail,expires:clock()+ttlMs,timer});
    return key;
  }
  return async function paginate(owner,scope,params,read,collection=null){
    const partition=JSON.stringify([scope,collection]);
    if(!params.has('limit')&&!params.has('cursor'))return read();
    const cursor=params.get('cursor');
    let parent=null;
    const seen=new Set();
    if(cursor!==null){
      const prior=cursors.get(cursor);
      if(params.getAll('cursor').length!==1||!prior||prior.owner!==owner||prior.scope!==partition)throw expired();
      if(prior.expires<=clock()){drop(cursor);throw expired()}
      parent=prior.tail;
      const prefix=[];
      for(let node=parent;node;node=node.parent)prefix.push(node.ids);
      for(let i=prefix.length-1;i>=0;i--)for(const id of prefix[i])seen.add(id);
    }
    const raw=params.get('limit');
    if(params.getAll('limit').length!==1||!/^\d{1,2}$/.test(raw)||raw.startsWith('0')||Number(raw)>MAX_PAGE)throw invalid();
    const limit=Number(raw);
    const result=await read({limit,excludedIds:[...seen]});
    const {page,clips}=result;
    if(!Number.isSafeInteger(page?.total)||page.total<clips.length||clips.length>limit||
       typeof page.hasMore!=='boolean'||(page.hasMore&&(clips.length!==limit||page.total<=limit)))throw failed();
    const ids=[];
    for(const clip of clips){
      const id=clip.jobId+':'+clip.id;
      if(seen.has(id)||(scope!==null&&clip.jobId!==scope))throw failed();
      seen.add(id);
      ids.push(id);
    }
    const nextCursor=page.hasMore?save(owner,partition,parent,ids,seen.size):null;
    return {...result,page:{nextCursor,total:page.total,
      ...(page.supportedGroups!=null?{supportedGroups:page.supportedGroups,matchedLabels:page.matchedLabels}:{})}};
  };
}
