// Public release metadata only. Neither profile features nor uploads enter this index.
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {validKey} from './web/release.js';

const missing=()=>Object.assign(Error('Для этой сцены подборка недоступна. Попробуйте другую сцену.'),{status:404});
const invalid=()=>Object.assign(Error('Проверьте текст и параметры поиска.'),{status:400});
const changed=()=>Object.assign(Error('Подборка изменилась. Начните поиск заново.'),{status:409});
const unavailable=()=>Object.assign(Error('Поиск у издателей временно недоступен. Можно открыть каталог фильмов.'),{status:503});

export function directoryRevision(library){
  const hash=createHash('sha256');
  for(const name of ['official-scenes.json','official/titles-ru.json','official/labels-ru.json','official/descriptions.json','official/contexts.json']){
    hash.update(createHash('sha256').update(readFileSync(join(library,name))).digest());
  }
  return hash.digest('hex');
}

export function relatedKeys({library,folder,documents,revision}){
  let metadata=documents;
  if(!metadata&&folder){
    try{metadata=JSON.parse(readFileSync(join(folder,'centers.json'),'utf8'))}
    catch{return new Set()}
  }
  if(metadata?.revision!==revision||metadata.width!==896)return new Set();
  const contexts=JSON.parse(readFileSync(join(library,'official/contexts.json'),'utf8'));
  const keys=new Set(Object.entries(contexts).filter(([,texts])=>texts.some(Boolean)).map(([key])=>key));
  // A supplied health record must agree with the complete inventory.
  return !documents||documents.references===keys.size?keys:new Set();
}

export function createDirectorySearch({client,releases,inventory,titles,visibility,encoder,revision}){
  const index=new Map(),movies=new Set(releases.eligible([]));
  for(const movieId of movies){
    const title=titles[movieId],group=releases.get(movieId);
    if(typeof title!=='string'||!title.trim())throw Error('Missing directory title');
    for(const scene of group)index.set(scene.videoId,{movieId,title,scene,count:group.length});
  }
  const scope={movies:movies.size,scenes:index.size};
  const secret=randomBytes(32);
  const omit=owner=>visibility.excludedIds(owner).filter(k=>movies.has(k)).sort();
  function enabled(info){
    return info?.revision===revision&&info.size===index.size&&[0,896].includes(info.width);
  }
  async function find(owner,body){
    const {query,reference,literalOnly=false,offset=0,limit=6,token}=body??{};
    const anchored=reference!==undefined,distinct=body?.distinct===undefined?anchored:body.distinct;
    const badMode=anchored
      ? !validKey(reference)||query!==undefined||literalOnly||!distinct
      : typeof query!=='string'||query.trim().length<2||query.length>240||!/[\p{L}\p{N}]/u.test(query);
    if(badMode
      ||typeof distinct!=='boolean'||typeof literalOnly!=='boolean'||!Number.isSafeInteger(offset)||offset<0||offset>index.size
      ||!Number.isSafeInteger(limit)||limit<1||limit>24
      ||(offset?(typeof token!=='string'||!/^[-_A-Za-z0-9]{43}$/.test(token)):token!==undefined)
      ||Object.keys(body).some(k=>!['query','reference','distinct','literalOnly','offset','limit','token'].includes(k)))throw invalid();
    const {documents}=await client.health();
    if(!enabled(documents))throw unavailable();
    if(anchored&&(!documents.width||!documents.references))throw unavailable();
    const installed=inventory?await inventory():null;
    const entryFor=id=>{
      const entry=index.get(id);
      return entry&&installed&&!installed.contains(entry.movieId)?{...entry,onlyPublisher:true}:entry;
    };
    const anchor=anchored?entryFor(reference):undefined;
    if(anchored&&(!anchor?.scene.related||omit(owner).includes(anchor.movieId)))throw missing();
    const text=query?.trim().replace(/\s+/gu,' ');
    let vector;
    if(!anchored&&!literalOnly&&documents.width&&encoder.configured){
      try{vector=await encoder.encode(text)}
      catch(err){
        // Worker unavailable: retain literal matching, and tell the user.
        // Respect backpressure instead of pushing another query to the JVM.
        if(err?.status!==503)throw err;
      }
    }
    const blocked=omit(owner);
    // Never splice a semantic page into a literal one, or silently skip a
    // position after a dismissal, model change or restart. No query cache.
    const cursor=createHmac('sha256',secret)
      .update(JSON.stringify([owner,revision,text,reference,distinct,literalOnly,!!vector,blocked])).digest('base64url');
    if(offset&&token!==cursor)throw changed();
    const source=anchored?{reference}:{text,vector};
    const data=await client.documents({revision,...source,blocked,distinct,offset,limit});
    if(omit(owner).join(',')!==blocked.join(','))throw changed();
    const excluded=new Set(blocked);
    if(anchor)excluded.add(anchor.movieId);
    if(data.total>(distinct?movies.size-excluded.size:index.size)||(anchored&&!data.dense))throw unavailable();
    const items=data.items.map(({id,literal})=>{
      const entry=entryFor(id);
      if(!entry||excluded.has(entry.movieId)||(anchored&&(literal||!entry.scene.related)))throw unavailable();
      if(distinct)excluded.add(entry.movieId);
      return {...entry,literal};
    });
    return {items,total:data.total,more:data.more,dense:data.dense,scope,offset,...(anchor?{anchor}:{}),...(data.more?{token:cursor}:{})};
  }
  return {find,enabled};
}
