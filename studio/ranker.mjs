import {createMovieKeys} from './movie-keys.mjs';
import {validKey} from './web/release.js';
import {publicSnapshot,projectSelection} from './scene-index.mjs';
import {createRankTransport} from './rank-transport.mjs';
import {MAX_MOVIE_SIGNALS} from './catalog.mjs';
import {MAX_PAGE,MAX_EXCLUSIONS} from './pages.mjs';

// This is the only HTTP boundary with the Java service. No user IDs, cookies,
// video frames, private notes or arbitrary URLs are sent across it.
const failure=()=>Object.assign(new Error('Сервис рекомендаций временно недоступен. Повторите запрос.'),{status:503});
const validId=id=>typeof id==='string'&&/^[1-9]\d{0,9}$/.test(id);
const unit=x=>Number.isFinite(x)&&x>=0&&x<=1;
function requireReply(ok){if(!ok)throw failure()}
const sceneId=id=>typeof id==='string'&&id.length<=256&&id.trim().length>0;
const idList=ids=>Array.isArray(ids)&&ids.length<=MAX_EXCLUSIONS&&ids.every(sceneId)&&new Set(ids).size===ids.length;
function scenePage({limit,excludedIds,blockedGroups,focus,shownIds=[],favoriteGenres=false}){
  requireReply(Number.isInteger(limit)&&limit>=1&&limit<=MAX_PAGE&&idList(excludedIds)&&
    idList(shownIds)&&idList(blockedGroups)&&(focus===null||sceneId(focus)));
  requireReply(typeof favoriteGenres==='boolean');
  return {limit,excludedIds,blockedGroups,focus,...(shownIds.length?{shownIds}:{}),...(favoriteGenres?{favoriteGenres}:{})};
}
function checkScenePage(result,page,candidates,pending){
  const blocked=new Set(page.blockedGroups),excluded=new Set(page.excludedIds),groups=new Set();
  const shown=new Set(page.shownIds);
  let eligible=0;
  for(const c of candidates){
    const key=c.movieId?'movie:'+c.movieId:'file:'+(c.groupId||c.sourceId);
    if(!blocked.has(key))groups.add(key);
    if(blocked.has(key)||shown.has(c.id)||(page.focus!==null&&c.sourceId!==page.focus)){
      pending.delete(c.id);
      continue;
    }
    eligible++;
    if(excluded.has(c.id))pending.delete(c.id);
  }
  // Java also removes overlapping cuts. The raw candidate count is an upper bound.
  const {total,hasMore}=result.page??{},count=result.items.length;
  requireReply(Number.isSafeInteger(total)&&total>=count&&total<=eligible&&
    (eligible===0||total>0||shown.size>0)&&typeof hasMore==='boolean'&&count<=page.limit);
  if(page.favoriteGenres){
    const n=result.page.supportedGroups;
    requireReply(Number.isSafeInteger(n)&&n>=0&&n<=groups.size&&idList(result.page.matchedLabels)
      &&!!n===!!result.page.matchedLabels.length);
  }
  if(hasMore)requireReply(count===page.limit&&total>count&&pending.size>count);
  else requireReply(total-count<=eligible-pending.size);
  requireReply(result.slate.sources.every(s=>groups.delete(s.key))&&!groups.size);
}
const learnedPath='/v2/movies/learned';
const previewLimit=10;
const positiveInt=n=>Number.isSafeInteger(n)&&n>0;
function previewItems(page,rated,timed){
  const {policy,pool,total,items}=page;
  requireReply(timed?['learned','arrivals','implicit','unknown'].includes(policy):policy==='no-times');
  requireReply(Number.isSafeInteger(pool)&&pool>=0&&pool===total&&items.length===Math.min(pool,previewLimit));
  const seen=new Set(rated),positions=new Set();
  return items.map(({rank,movie},index)=>{
    const {id,title,year,genres,ratingsCount,rating,sourceScore,score,reason,
      reasonMovieId,reasonCount,baseRank,rank:before,channels}=movie;
    requireReply(rank===index+1&&validId(id)&&!seen.has(id)&&positiveInt(before)&&before<=pool
      &&!positions.has(before)&&(policy==='learned'||before===rank)&&positiveInt(baseRank)
      &&typeof title==='string'&&title.trim()&&(year==null||positiveInt(year))
      &&Array.isArray(genres)&&genres.every(g=>typeof g==='string')
      &&Number.isSafeInteger(ratingsCount)&&ratingsCount>=0
      &&(rating==null||Number.isFinite(rating)&&rating>=0&&rating<=5)
      &&unit(sourceScore)&&unit(score)&&typeof reason==='string'
      &&(reasonMovieId==null||rated.has(reasonMovieId))&&(reasonCount==null||positiveInt(reasonCount))
      &&Array.isArray(channels)&&channels.length&&channels.every(c=>typeof c==='string'&&c.length));
    seen.add(id);
    positions.add(before);
    const ruTitle=typeof movie.ruTitle==='string'?movie.ruTitle:null;
    return {rank,movie:{id,title,ruTitle,year,genres,ratingsCount,rating,sourceScore,score,reason,
      reasonMovieId,reasonCount,baseRank,rank:before,channels}};
  });
}
export function encodeVector(values){
  if(!values?.length)return '';
  if(values.length!==512||!values.every(Number.isFinite))throw new Error('Invalid CLIP vector');
  const scale=Math.max(...values.map(Math.abs))||1;
  return Buffer.from(Int8Array.from(values,v=>Math.round(127*v/scale)).buffer).toString('base64');
}
// Analysis vectors are immutable after parsing. Their identity is local to one analysis,
// unlike scene labels such as c01, which can recur across private jobs.
// Evicting or deleting an analysis also releases the keys in this weak cache.
const encodedVectors=new WeakMap();
function packedVector(values){
  if(!values?.length)return '';
  const hit=encodedVectors.get(values);
  if(hit!==undefined)return hit;
  const encoded=encodeVector(values);
  encodedVectors.set(values,encoded);
  return encoded;
}
// Legacy analyses contain the original priority only. New files retain observations,
// so a change of review weights needs no FFmpeg/CLIP reprocessing.
export function reviewSignals(c){
  const {sustainedMotion,semanticChange,textureCoverage,clipSimilarity,topicSupport,audioDb}=c.features??{};
  if(topicSupport===undefined)return {quality:c.quality,appeal:c.appeal};
  return {quality:c.quality,review:{sustainedMotion,semanticChange,textureCoverage,clipSimilarity,topicSupport,audioDb}};
}
const originals=new WeakMap();
export function candidate(job,c,mode) {
  // DraftRanking has a separate, strict schema for one source. Grouping
  // fields are only part of scene retrieval, including on public samples.
  const draft=mode==='draft';
  const vector=key=>draft||mode==='feed'?packedVector(c[key]):'';
  const row={id:job.id+':'+c.id,sourceId:job.id,movieId:job.source?.id||job.sourceId||null,
    ...(!draft && job.groupId?{groupId:job.groupId}:{}),
    ...(!draft && job.demo && job.collection?{collection:job.collection}:{}),
    genres:job.source?.genres??[],sourceScore:job.source?.score??.5,start:c.start,end:c.end,
    ...reviewSignals(c),image:vector('imageEmbedding'),
    video:vector('videoEmbedding'),text:vector('textEmbedding')};
  if(job.demo&&mode==='feed')originals.set(row,c);
  return row;
}

export function createRanker(url,request=fetch,keys=createMovieKeys()){
  const transport=createRankTransport(url,request);
  let handle,active=false,allowPreview=false,profileOnly=false,profileSearch;
  let mountedSelection;
  function mountLibrary(jobs,load){
    mountedSelection=undefined;
    handle=publicSnapshot(jobs,load,candidate).handle;
    active=false;
  }
  let version,updating;
  async function syncKeys({count,revision,size}){
    const token=revision+'/'+count+'/'+(size??'');
    if(version===token)return;
    if(updating)await updating;
    if(version===token)return;
    const refresh=async()=>{
      if(count)await transport.invoke('/v2/movies/aliases',undefined,groups=>keys.install(groups,count));
      else keys.install([],0);
      version=token;
      cache.clear();
    };
    updating=refresh().finally(()=>{updating=undefined});
    await updating;
  }
  async function health(){
    const result=await transport.health();
    if(result.ready){
      try {await syncKeys(result.aliases??{count:0,revision:0})}
      catch {return {ready:false,orderPreview:false}}
    }
    allowPreview=result.scenePreview===true;
    profileOnly=result.profileOnly===true;
    profileSearch=result.profileSearch===true;
    active=!!handle&&result.ready&&result.sceneIndex?.revision===handle.revision&&result.sceneIndex?.size===handle.size;
    return result;
  }
  function state(){
    return {...transport.state(),...(profileOnly?{profileOnly:true}:{}),...(profileSearch?{profileSearch:true}:{}),...(handle?{indexedScenes:active?handle.size:0}:{})};
  }
  function invoke(path,payload,validate){
    const engine={'/v2/documents':'documents-v1','/v2/search':'cinatra-core/search-v1','/v2/movies':'cinatra-core/movies-v2','/v2/draft':'cinatra-core/draft-v1',
      [learnedPath]:'cinatra-core/movies-learned-v1','/v2/discovery':'cinatra-core/discovery-v1',
      '/v2/clips':'cinatra-core/scenes-v2'}[path];
    return transport.invoke(path,payload,result=>{
      requireReply(result.engine===engine&&Array.isArray(result.items));
      validate(result);
    });
  }
  async function documents(payload){
    return invoke('/v2/documents',payload,r=>{
      const {revision,vector,reference,offset,limit}=payload;
      requireReply(r.revision===revision&&r.dense===!!(vector||reference)&&Number.isSafeInteger(r.total)
        &&r.total>=0&&r.total<=16384&&r.items.length===Math.max(0,Math.min(limit,r.total-offset))
        &&r.more===(offset+r.items.length<r.total));
      const seen=new Set();
      let prev=Infinity;
      for(const row of r.items){
        requireReply(validKey(row?.id)
          &&!seen.has(row.id)&&typeof row.literal==='boolean'&&(r.dense||row.literal)
          &&(!reference||(row.id!==reference&&!row.literal))
          &&Number.isFinite(row.score)&&row.score>0&&row.score<=prev);
        seen.add(row.id);
        prev=row.score;
      }
    });
  }
  async function discover(payload){
    const eligible=new Set(payload.eligible),examples=new Set(payload.examples?.map(e=>e.id));
    const votes=new Map(payload.votes.map(v=>[v.id,v.weight]));
    const observed=new Set([...(payload.events??[]),...(payload.watches??[])].map(e=>e.movieId));
    return invoke('/v2/discovery',payload,r=>{
      requireReply(idList(r.references)&&r.references.length<=80&&r.references.every(id=>examples.has(id)));
      requireReply(idList(r.movieOrder)&&r.movieOrder.every(id=>eligible.has(id)));
      if(payload.mode==='gallery')return requireReply(!r.items.length&&!r.movieOrder.length);
      const seen=new Set();
      requireReply(!r.references.length&&r.items.length<=MAX_MOVIE_SIGNALS);
      for(const s of r.items){
        requireReply(validId(s.id)&&!seen.has(s.id)&&Number.isFinite(s.weight)&&
          (s.origin==='manual'?votes.get(s.id)===s.weight:
            s.origin==='clips'&&!votes.has(s.id)&&observed.has(s.id)&&Math.abs(s.weight)<1));
        seen.add(s.id);
      }
      requireReply([...votes.keys()].every(id=>seen.has(id)));
      if(payload.mode==='profile')return requireReply(!r.movieOrder.length&&r.head==null&&r.playable==null);
      requireReply(r.playable.total===r.movieOrder.length);
      for(const lane of [r.head,r.playable]){
        requireReply(lane.engine==='cinatra-core/movies-v2'&&typeof lane.available==='boolean'&&
          Array.isArray(lane.genres)&&Array.isArray(lane.items)&&Number.isSafeInteger(lane.total)&&
          lane.items.length<=Math.min(60,lane.total));
        const ids=new Set();
        for(const m of lane.items){
          requireReply(validId(m.id)&&!payload.blockedIds?.includes(m.id)&&!ids.has(m.id)&&typeof m.title==='string'&&Array.isArray(m.genres)&&
            unit(m.sourceScore)&&(lane===r.head||r.movieOrder.includes(m.id)));
          ids.add(m.id);
        }
      }
    });
  }
  async function learned({signals,ageSeconds,gapSeconds}){
    requireReply(Array.isArray(signals)&&signals.length>0&&signals.length<=MAX_MOVIE_SIGNALS);
    const rated=new Set();
    const votes=signals.map(s=>{
      requireReply(validId(s?.id)&&!rated.has(s.id)&&[1,-1].includes(s.weight));
      rated.add(s.id);
      return {id:s.id,weight:s.weight};
    });
    const payload={signals:votes,limit:previewLimit};
    const timed=ageSeconds!==undefined||gapSeconds!==undefined;
    if(timed){
      requireReply(Number.isSafeInteger(ageSeconds)&&Number.isSafeInteger(gapSeconds)
        &&gapSeconds>=0&&gapSeconds<=ageSeconds&&ageSeconds<=7*86400);
      Object.assign(payload,{ageSeconds,gapSeconds});
    }
    const {policy,pool,items}=await invoke(learnedPath,payload,page=>{
      page.items=previewItems(page,rated,timed);
    });
    return {policy,pool,items};
  }
  async function movies({query='',limit=24,offset=0,genre='',since,until,signals=[],lookup=[],mode='personal',similarTo=null,eligibleIds,channel,blockedIds}={}){
    const constrained=Array.isArray(eligibleIds);
    const params=similarTo?{similarTo,limit,blockedIds}
      : {query,limit,offset,genre,since,until,eligibleIds,channel,blockedIds,signals:signals.map(({id,weight})=>({id,weight})),lookup,mode};
    const data=await invoke('/v2/movies',params,r=>{
      requireReply(typeof r.available==='boolean'&&Array.isArray(r.genres)&&Number.isInteger(r.total)
        &&r.items.length<=Math.max(params.limit,params.lookup?.length??0));
      if(similarTo)requireReply(r.similarTo===similarTo);
      const seen=new Set();
      for(const m of r.items){
        requireReply(validId(m.id)&&!blockedIds?.includes(m.id)&&(!constrained||eligibleIds.includes(m.id))&&m.id!==similarTo&&!seen.has(m.id)&&typeof m.title==='string'
          &&Array.isArray(m.genres)&&unit(m.sourceScore));
        if(since!=null||until!=null)requireReply(Number.isInteger(m.year)
          &&(since==null||m.year>=since)&&(until==null||m.year<=until));
        if(channel)requireReply(Array.isArray(m.channels)&&m.channels.includes(channel));
        seen.add(m.id);
      }
    });
    for(const row of data.items){
      const group=keys.members(row.id);
      if(group.length>1)row.aliases=group;
    }
    return data;
  }

  const cache=new Map();
  async function lookupMovies(ids){
    const keys=[...new Set(ids.filter(validId))];
    // An in-flight response can be larger than the shared metadata cache.
    // Retain its rows locally even if another lookup evicts them mid-batch.
    const found=new Map(),missing=[];
    for(const id of keys){
      if(cache.has(id))found.set(id,cache.get(id));
      else missing.push(id);
    }
    for(let i=0;i<missing.length;i+=100){
      const lookup=missing.slice(i,i+100);
      const {items,available}=await movies({lookup});
      if(!available)break;
      const byId=new Map(items.map(row=>[row.id,row]));
      for(const id of lookup){
        // Cache catalogue metadata only. Never cache a user's recommendations.
        if(cache.size>=1024&&!cache.has(id))cache.delete(cache.keys().next().value);
        const row=byId.get(id)??null;
        found.set(id,row);
        cache.set(id,row);
      }
    }
    return keys.map(id=>found.get(id)).filter(Boolean);
  }
  async function source(id){
    const [m]=await lookupMovies([id]);
    return m?{id:m.id,title:m.title,ruTitle:m.ruTitle,year:m.year,genres:m.genres,score:m.sourceScore,ratingsCount:m.ratingsCount}:null;
  }
  function projection(candidates){
    if(mountedSelection?.input===candidates)return mountedSelection.selection;
    const selection=projectSelection(handle,candidates,originals);
    // Memoize the complete immutable export only. Every upload, reordered
    // subset, hidden film and mixed request still gets its own projection.
    if(selection&&Object.isFrozen(candidates)&&candidates.length===handle.size&&!selection.candidates.length
      &&selection.index.order.every((row,i)=>row===i&&Object.isFrozen(candidates[i])))
      mountedSelection={input:candidates,selection};
    return selection;
  }
  async function scenes(mode,candidates,rows,preferences,{movieOrder,context=[],page,watches=[],preview=false}={}){
    const pending=new Set(candidates.map(c=>c.id)),now=Date.now();
    const references=new Set(context.map(c=>c.id));
    const events=rows.map(e=>({id:e.jobId+':'+e.clipId,type:e.type,
      ageSec:Math.max(0,Math.floor((now-e.at)/1000))})).filter(e=>pending.has(e.id)||references.has(e.id));
    if(page)requireReply(mode==='feed'&&Array.isArray(movieOrder));
    const window=page?scenePage(page):undefined;
    const visible=watches.filter(e=>pending.has(e.id)||references.has(e.id));
    const reduced=preview&&allowPreview;
    if(reduced)requireReply(mode==='feed'&&Array.isArray(movieOrder)&&!window);
    const input={mode,candidates,events,preferences,movieOrder,context,page:window,...(reduced?{preview:true}:{}),
      ...(visible.length?{watches:visible}:{})};
    const selection=active&&mode==='feed'&&projection(candidates);
    const validate=r=>{
      if(movieOrder){
        requireReply(Array.isArray(r.slate?.sources)&&r.slate.sources.every(s=>
          typeof s.key==='string'&&typeof s.reason==='string')&&
          ['shortlist','finalists','selected'].every(k=>Number.isSafeInteger(r.slate[k])&&r.slate[k]>=0));
      }
      if(reduced){
        const sources=new Map(candidates.map(c=>[c.id,c.sourceId]));
        const expected=new Set(sources.values());
        requireReply(Number.isSafeInteger(r.available)&&r.available>=r.items.length&&r.available<=candidates.length);
        for(const row of r.items)requireReply(expected.delete(sources.get(row.id)));
        requireReply(expected.size===0);
      }
      if(window)checkScenePage(r,window,candidates,pending);
      else requireReply(r.items.length>0);
      for(const m of r.items)requireReply(pending.delete(m.id)&&unit(m.score)
        &&Number.isFinite(m.affinity)&&Math.abs(m.affinity)<=1&&Number.isInteger(m.seen)&&m.seen>=0
        &&typeof m.reason==='string'&&typeof m.selected==='boolean'&&typeof m.disliked==='boolean'
        &&(m.genreMatch===undefined||typeof m.genreMatch==='boolean')
        &&(m.visualPromotion===undefined||typeof m.visualPromotion==='boolean'));
    };
    if(selection){
      try{return await invoke('/v2/clips',{...input,...selection},validate)}
      catch(error){
        if(!error.indexChanged)throw error;
        // A replacement ranker may lack this exact export. Replay the same
        // visibility snapshot inline once, with all grant checks still intact.
        active=false;
      }
    }
    return invoke('/v2/clips',input,validate);
  }
  // Descriptor IDs are scoped to this call. Do not resolve them against the
  // local media shard, even when an external and a local identifier collide.
  async function descriptions({rows,votes,prototypes}){
    if(profileSearch===undefined)await health();
    if(!profileSearch)return null;
    const ids=new Set(rows.map(row=>row.id));
    requireReply(ids.size===rows.length&&rows.length>0&&rows.length<=128);
    const input={mode:'profile',limit:rows.length,profile:{rows,votes,prototypes}};
    const result=await invoke('/v2/search',input,data=>{
      requireReply(data.more===false&&data.items.length===rows.length);
      let previous=Infinity;
      for(const hit of data.items){
        requireReply(hit&&ids.delete(hit.id)&&Number.isFinite(hit.score)&&Math.abs(hit.score)<=1
          &&hit.score===hit.evidence&&hit.score<=previous);
        previous=hit.score;
      }
    });
    return result.items.map(hit=>hit.id);
  }
  async function search(input){
    const candidates=input.candidates;
    const selection=active&&projectSelection(handle,candidates,originals);
    const ids=new Set(candidates.map(row=>row.id));
    const validate=result=>{
      requireReply(typeof result.more==='boolean'&&result.items.length<=input.limit&&(!result.more||result.items.length===input.limit));
      let previous=Infinity;
      for(const hit of result.items){
        requireReply(hit&&ids.delete(hit.id)&&Number.isFinite(hit.score)&&Math.abs(hit.score)<=1
          &&Number.isFinite(hit.evidence)&&Math.abs(hit.evidence)<=1&&hit.evidence<=previous);
        previous=hit.evidence;
      }
    };
    if(selection){
      try{return await invoke('/v2/search',{...input,...selection},validate)}
      catch(error){
        if(!error.indexChanged)throw error;
        active=false;
      }
    }
    return invoke('/v2/search',input,validate);
  }
  async function draft(payload){
    return invoke('/v2/draft',payload,r=>{
      requireReply(r.items.length===3&&r.targetMs===payload.targetMs);
      const pending=new Set(payload.locked),available=new Map(payload.candidates.map(c=>[c.id,c]));
      let sum=0,last=0;
      for(const item of r.items){
        const {id,inMs,outMs,score,reason,speechCut}=item;
        const c=available.get(id);
        requireReply(c&&!payload.excluded.includes(id)&&c.start>=last&&unit(score)
          &&typeof reason==='string'&&typeof speechCut==='boolean'&&Number.isInteger(inMs)&&inMs>=0
          &&Number.isInteger(outMs)&&outMs-inMs>=500&&outMs<=Math.round((c.end-c.start)*1000));
        pending.delete(id);available.delete(id);
        last=c.end;sum+=outMs-inMs;
      }
      requireReply(pending.size===0&&sum===r.durationMs&&sum<=r.targetMs);
    });
  }
  let vocabulary;
  function lexicon(){
    return vocabulary??=transport.invoke('/v2/brief-lexicon',undefined,r=>{
      for(const list of [r.groups,r.skip])requireReply(Array.isArray(list)&&list.length>0&&
        list.every(line=>typeof line==='string'&&line.trim().length>0));
    }).catch(error=>{vocabulary=undefined;throw error});
  }
  let examples;
  async function exampleProfile(profile){
    const names=['animation','thriller'];
    if(!names.includes(profile))throw Object.assign(new Error('Выберите профиль рекомендаций.'),{status:400});
    examples??=transport.invoke('/v2/example-profiles',undefined,r=>{
      for(const name of names){
        const {signals,ageSeconds,gapSeconds}=r[name]??{};
        requireReply(Array.isArray(signals)&&signals.length>0&&signals.length<=MAX_MOVIE_SIGNALS&&
          signals.every(s=>validId(s?.id)&&[1,-1].includes(s.weight))&&
          new Set(signals.map(s=>s.id)).size===signals.length&&Number.isSafeInteger(ageSeconds)&&
          Number.isSafeInteger(gapSeconds)&&gapSeconds>=0&&gapSeconds<=ageSeconds&&ageSeconds<=7*86400);
      }
    }).catch(error=>{examples=undefined;throw error});
    const {signals,ageSeconds,gapSeconds}=(await examples)[profile];
    return {signals:signals.map(({id,weight})=>({id,weight})),ageSeconds,gapSeconds};
  }
  return {catalogVersion:()=>version,documents,lexicon,exampleProfile,source,lookupMovies,movies,learned,scenes,search,descriptions,draft,discover,health,state,mountLibrary};
}
