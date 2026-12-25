import {allows,filmKey,visibleScenes} from './visibility.mjs';
import {candidate,reviewSignals} from './ranker.mjs';
import {createSceneInputs} from './scene-inputs.mjs';
import {observations,MAX_MOVIE_SIGNALS} from './catalog.mjs';
import {MAX_EXCLUSIONS} from './pages.mjs';

const unique=values=>[...new Set(values.filter(Boolean))];
const ensure=(value,status=503)=>{
  if(!value)throw Object.assign(new Error(status===409?'Медиатека изменилась. Обновите страницу.':'Не удалось собрать выдачу.'),{status});
};

// A request-scoped snapshot. Only accessible footage contributes features or poster URLs.
// The global and playable lanes share the full profile but use different candidate sets.
export function createDiscovery({client,visibility,history,manual,load,engagement=()=>[],shown=()=>[]}){
  const sceneInputs=createSceneInputs(load,candidate);
  function watchHistory(owner,jobs){
    const grants=new Map(jobs.map(j=>[j.id,j]));
    const now=Date.now();
    return engagement(owner).flatMap(({jobId,clipId,watchFraction,skipped,at})=>{
      const job=grants.get(jobId);
      if(!job||!allows(job,clipId))return [];
      return [{id:jobId+':'+clipId,movieId:job.sourceId||null,fraction:watchFraction,
        skipped,ageSec:Math.max(0,Math.floor((now-at)/1000))}];
    });
  }
  // A single web request can otherwise occupy multiple entries in the
  // bounded ranker queue. Preserve parallelism while there is spare capacity.
  async function pair(first,second){
    if(client.state?.().queued>0)return [await first(),await second()];
    return Promise.all([first(),second()]);
  }

  async function snapshot(owner,{personal=true,mixed=false,focus=null,paging,collection=null,wholeFilm=false,profileOnly=false,
      votes=manual(owner)}={}){
    const events=history(owner);
    const recent=personal?events:[];
    const opinions=personal?votes:[];
    let hiddenFilms=visibility.hidden(owner);
    const hidden=new Set(hiddenFilms.map(f=>f.filmKey));
    const blockedIds=[...hidden].filter(k=>k.startsWith('movie:')).map(k=>k.slice(6));
    const blocks=blockedIds.length?{blockedIds}:{};
    let jobs=visibility.library(owner,mixed);
    if(focus)jobs=[...jobs.filter(j=>j.id!==focus.id),focus];
    const watches=watchHistory(owner,jobs);
    const grants=new Map(jobs.map(j=>[j.id,j]));
    const actions=observations(events,grants);
    // Hidden films may contribute a past reaction, so retain their grants too.
    const checkGrants=()=>ensure([...grants.values()].every(j=>visibility.current(j,owner)),409);
    const checkHidden=()=>{
      hiddenFilms=visibility.hidden(owner);
      const current=new Set(hiddenFilms.map(f=>f.filmKey));
      ensure(current.size===hidden.size&&[...hidden].every(key=>current.has(key)),409);
    };
    jobs=jobs.filter(j=>!hidden.has(filmKey(j)));
    const hasModern=jobs.some(j=>j.demo&&j.collection==='modern');
    if(wholeFilm)jobs=jobs.filter(j=>j.demo&&filmKey(j)===filmKey(focus));
    if(collection)jobs=jobs.filter(j=>j.demo&&j.collection===collection);
    const eligible=unique(jobs.map(j=>j.sourceId));
    const series=new Map();
    for(const job of jobs)if(job.demo&&!series.has(filmKey(job)))series.set(filmKey(job),job.id);
    const mode=personal?'personal':'popular';
    function fetchPage({query='',genre='',since,until,offset=0,limit=60,onlyClips=false,channel,directory,picker=false}={}){
      // Explicit catalogue search can find a previously rated film. The
      // preference picker must remove these IDs before computing the page.
      const omit=picker?{blockedIds:[...new Set([...blockedIds,...votes.map(v=>v.id)])]}:query?{}:blocks;
      return client.movies({query,genre,since,until,offset,limit,mode,signals,channel,...omit,
        eligibleIds:directory??(onlyClips?eligible:undefined)});
    }
    const {head:global,playable,movieOrder,items:signals}=await client.discover({
      mode:profileOnly&&client.state?.().profileOnly?'profile':mode,
      votes:votes.map(({id,weight})=>({id,weight})),events:actions,eligible:profileOnly?[]:eligible,
      ...blocks,...(watches.length?{watches}:{})
    });
    checkGrants();
    if(profileOnly)return {page:fetchPage,signals,checkGrants,checkHidden,
      playableIds:()=>new Set(jobs.filter(j=>j.sourceId&&visibleScenes(j,load(j.id)).length).map(j=>j.sourceId))};
    const metadata=client.lookupMovies([...eligible,...signals.map(s=>s.id)]);
    async function page(filters){
      if(!filters.directory&&!filters.query&&!filters.genre&&!filters.since&&!filters.until&&!filters.channel&&filters.offset===0){
        const data=filters.onlyClips?playable:global;
        if(data.items.length<Math.min(data.total,filters.limit))return fetchPage(filters);
        return {...data,items:data.items.slice(0,filters.limit)};
      }
      return fetchPage(filters);
    }
    async function rank(){
      const all=global,details=await metadata;
      const films=new Map(details.map(m=>[m.id,m]));
      const preferences=opinions.map(({id,weight})=>({id,weight,genres:films.get(id)?.genres??[]}));
      checkGrants();
      // Hidden jobs are already absent from the candidates. Pass the current
      // block list too, never the cursor, viewer identity or authorization.
      // A cursor tracks the cards already delivered in this feed. Remove
      // those from the cross-refresh exclusions so the page total stays stable.
      const suppress=mixed&&(!focus||paging);
      const shownIds=new Set(suppress?shown(owner):[]);
      for(const id of paging?.excludedIds??[])shownIds.delete(id);
      const window=paging?{...paging,blockedGroups:[...hidden].slice(0,MAX_EXCLUSIONS),focus:wholeFilm?null:focus?.id??null,shownIds}:undefined;
      const ranked=await rankClips(jobs,'feed',films,recent,preferences,movieOrder,[],window,personal?watches:[],!mixed);
      if(suppress&&!paging){
        const before=ranked.clips.length;
        ranked.clips=ranked.clips.filter(c=>!shownIds.has(c.jobId+':'+c.id));
        ranked.suppressed=before-ranked.clips.length;
      }
      checkGrants();
      if(mixed){
        checkHidden();
        if(suppress){
          const latest=new Set(shown(owner));
          ensure(!ranked.clips.some(c=>latest.has(c.jobId+':'+c.id)),409);
        }
      }
      const {slate,clips,model,engine,sources}=ranked;
      const first=new Map();
      for(const clip of clips)if(!first.has(clip.jobId))first.set(clip.jobId,clip);
      // The source shelf and funnel cover the entire slate, including films
      // whose first clip belongs to a different page.
      const showcase=jobs.filter(j=>first.has(j.id)||(paging&&sources.has(filmKey(j)))).map(j=>{
        const clip=first.get(j.id);
        const source=sources.get(filmKey(j));
        return {jobId:j.id,title:j.title,...(j.demo?{shelfId:series.get(filmKey(j))}:{}),...(j.sourceStartSec!=null?{sourceStartSec:j.sourceStartSec}:{}),sourceId:j.sourceId||null,...(j.groupId?{groupId:j.groupId}:{}),poster:clip?.poster,src:clip?.src,
          clipTitle:clip?.title,clipId:clip?.id,sourceRank:source.sourceRank,reason:source.sourceReason,
          count:visibleScenes(j,load(j.id)).length,shared:!!j.shared,
          private:!!j.publication&&j.publication.state!=='live',credit:j.credit||null,url:j.url||null};
      }).sort((a,b)=>a.sourceRank-b.sourceRank ||
        (paging?0:(first.get(a.jobId)?.sceneRank??Infinity)-(first.get(b.jobId)?.sceneRank??Infinity)));
      const personalized=personal&&(preferences.length>0||ranked.historyUsed>0||signals.length>0);
      const videoRanking={sources:showcase.length,films:slate.sources.length,scenes:ranked.page?.total??ranked.available??clips.length,
        shortlist:slate.shortlist,finalists:slate.finalists,selected:slate.selected,personalized};
      return {clips,model,engine,showcase,videoRanking,...(hasModern?{hasModern:true}:{}),...(paging?{page:ranked.page}:{}),
        ...(ranked.suppressed?{suppressed:ranked.suppressed}:{}),
        funnel:{...all.retrieval,...videoRanking},historyCount:recent.length,opinionCount:opinions.length,hiddenFilms};
    }
    return {page,rank,metadata,signals,checkGrants,checkHidden};
  }

  async function rankClips(jobs,mode,films,recent,preferences,movieOrder,context=[],page,watches=[],preview=false){
    const {mapping,models,input,partCounts}=sceneInputs(jobs,mode,films,client.state?.().indexedScenes);
    const empty={sources:[],selected:0,shortlist:0,finalists:0};
    if(!input.length)return {clips:[],model:'',engine:'',slate:empty,sources:new Map(),historyUsed:0,
      page:page?{total:0,hasMore:false,...(page.favoriteGenres?{supportedGroups:0,matchedLabels:[]}:{})}:undefined};
    if(page){
      const shownIds=input.filter(c=>(!page.focus||page.focus===c.sourceId)&&page.shownIds.has(c.id)).map(c=>c.id);
      ensure(shownIds.length<=MAX_EXCLUSIONS);
      page={...page,shownIds};
    }
    const result=await client.scenes(mode,input,recent,preferences,{movieOrder,context,page,...(preview?{preview:true}:{}),...(watches.length?{watches}:{})});
    const slate=result.slate??empty;
    const sources=new Map(slate.sources.map((s,i)=>[s.key,{sourceRank:i+1,sourceReason:s.reason}]));
    const positions=new Map();
    // Preserve each film's displayed ordinal across pages even after reranking.
    for(const id of page?.excludedIds??[]){
      const prior=mapping.get(id);
      if(!prior)continue;
      const key=filmKey(prior.job);
      positions.set(key,(positions.get(key)??0)+1);
    }
    const clips=result.items.map(({id,score,reason,affinity,seen,selected,disliked,appeal,exploration,genreMatch,visualPromotion})=>{
      const {job,features,c}=mapping.get(id);
      const src='/media/'+job.id+'/'+c.id,key=filmKey(job);
      const sceneRank=(positions.get(key)??0)+1;
      positions.set(key,sceneRank);
      if(mode==='feed')ensure(sources.has(key));
      // The catalog only uses the lead scene and its ordinal for each tile.
      if(preview)return {id:c.id,jobId:job.id,title:c.title,src:src+'.mp4',poster:src+'.jpg',sceneRank};
      return {id:c.id,start:c.start,end:c.end,...(job.demo&&partCounts.get(key)>1?{multipart:true}:{}),...(job.sourceStartSec!=null?{sourceStartSec:job.sourceStartSec}:{}),quality:c.quality,appeal:appeal??c.appeal,sourceScore:features.sourceScore,
        ...(genreMatch?{genreMatch:true}:{}),...(visualPromotion?{visualPromotion:true}:{}),
        selected,disliked,affinity,seen,...(typeof exploration==='boolean'?{exploration}:{}),shared:!!job.shared,filmKey:key,jobId:job.id,jobTitle:job.title,movieId:features.movieId,
        credit:job.credit||null,url:job.url||null,title:c.title,reason:c.reason,features:c.features,
        ...(job.demo&&job.id!=='demo'&&job.description?{synopsis:job.description}:{}),
        ...(job.publication&&job.publication.state!=='live'?{private:true}:{}),
        score,rankReason:reason,src:src+'.mp4',poster:src+'.jpg',sceneRank,...sources.get(key)};
    });
    return {model:[...models].join(', '),engine:result.engine,clips,slate,sources,page:result.page,available:result.available,
      suppressed:page?.shownIds.length??0,
      historyUsed:recent.filter(e=>mapping.has(e.jobId+':'+e.clipId)).length+watches.filter(e=>mapping.has(e.id)).length};
  }

  async function catalog(owner,filters){
    // Even in the neutral comparison, the two lists exclude the same manual votes.
    // This tab never displays the local shelf. Resolve its count without scoring
    // every scene, or sending unrelated sources and playback URLs to the browser.
    // Opening a particular film always requests its full, permission-checked gallery.
    const omitShelf=filters.directory!=null||filters.cardsOnly;
    const view=await snapshot(owner,{personal:filters.mode==='personal',profileOnly:omitShelf});
    const getPage=()=>view.page(filters);
    let data,metadata,ranked={showcase:[]};
    if(omitShelf){
      [data,metadata]=await pair(getPage,()=>client.lookupMovies(view.signals.map(s=>s.id)));
    }else{
      // rank() awaits the metadata request already in flight.
      [ranked,data]=await pair(view.rank,getPage);
      metadata=await view.metadata;
    }
    // A filtered catalog request may finish after the scene ranking.
    view.checkGrants();
    view.checkHidden();
    const {showcase,videoRanking}=ranked;
    const available=omitShelf?view.playableIds():new Set(showcase.map(j=>j.sourceId).filter(Boolean));
    const byId=new Map(metadata.map(m=>[m.id,m]));
    const profile=view.signals.filter(s=>byId.has(s.id)).map(s=>({...byId.get(s.id),...s}));
    if(filters.onlyClips)data.items=data.items.filter(m=>available.has(m.id));
    const clipsTotal=data.available?available.size:0;
    if(filters.cardsOnly)return {...data,mode:filters.mode,profile,clipsTotal};
    return {...data,mode:filters.mode,profile,showcase,videoRanking,clipsTotal};
  }

  async function feed(owner,focus=null,paging,collection=null,wholeFilm=false){
    const result=await (await snapshot(owner,{mixed:true,focus,paging,collection,wholeFilm})).rank();
    const {showcase,videoRanking,...payload}=result;
    if(!focus)return payload;
    const examples=new Set(visibility.listJobs(owner).filter(j=>j.demo&&!j.studioOnly).map(j=>j.id));
    return {...payload,clips:result.clips.filter(c=>wholeFilm?c.filmKey===filmKey(focus):c.jobId===focus.id),filmKey:filmKey(focus),
      sourceOrder:showcase.filter(j=>examples.has(j.jobId))};
  }

  async function gallery(owner,movieId,personal){
    const all=visibility.library(owner);
    const jobs=all.filter(j=>j.sourceId===movieId);
    if(!jobs.length)return {movieId,clips:[],personalized:false};
    const recent=personal?history(owner):[],opinions=personal?manual(owner):[];
    const watches=personal?watchHistory(owner,all):[];
    const watched=new Set([...recent.map(e=>e.jobId+':'+e.clipId),...watches.map(e=>e.id)]);
    const rated=new Set(opinions.map(m=>m.id));
    const films=new Map((await client.lookupMovies([movieId,...rated])).map(m=>[m.id,m]));
    const preferences=opinions.map(({id,weight})=>({id,weight,genres:films.get(id)?.genres??[]}));
    // Send only reference descriptors. Core chooses the examples whose vectors are needed.
    const examples=new Map();
    for(const j of all){
      if(j.sourceId===movieId||!visibility.current(j,owner)||(!rated.has(j.sourceId)&&!recent.some(e=>e.jobId===j.id)&&!watches.some(e=>e.id.startsWith(j.id+':'))))continue;
      for(const c of visibleScenes(j,load(j.id))){
        const id=j.id+':'+c.id;
        if(watched.has(id)||rated.has(j.sourceId))examples.set(id,{job:j,c});
      }
    }
    const context=new Map(),referencesUsed=new Set();
    if(examples.size){
      const {references}=await client.discover({mode:'gallery',votes:opinions.map(({id,weight})=>({id,weight})),
        watched:[...watched].filter(id=>examples.has(id)).slice(0,80),examples:[...examples].map(([id,{job,c}])=>
          ({id,movieId:job.sourceId||null,...reviewSignals(c)}))});
      for(const id of references){
        const {job,c}=examples.get(id);
        ensure(visibility.current(job,owner),409);
        referencesUsed.add(job);
        context.set(id,candidate(job,c,'feed'));
      }
    }
    ensure(jobs.every(j=>visibility.current(j,owner)),409);
    // Affinity may be identical for every scene. Compare the actual two orders
    // against the same visible files, before returning a personalization badge.
    const compare=personal&&!!(preferences.length||recent.length||watches.length);
    const [result,neutral]=await Promise.all([
      rankClips(jobs,'feed',films,recent,preferences,[movieId],[...context.values()],undefined,watches),
      compare?rankClips(jobs,'feed',films,[],[],[movieId]):null
    ]);
    ensure([...jobs,...referencesUsed].every(j=>visibility.current(j,owner)),409);
    if(!neutral)return {movieId,clips:result.clips,personalized:false};
    const key=c=>c.jobId+':'+c.id;
    const before=new Map(neutral.clips.map((c,i)=>[key(c),i+1]));
    const clips=result.clips.map(c=>({...c,plainRank:before.get(key(c))??null}));
    const personalized=clips.length!==before.size||clips.some((c,i)=>c.plainRank!==i+1);
    return {movieId,clips,personalized,compared:true};
  }

  async function editor(owner,job){
    const metadata=await client.lookupMovies([job.sourceId]);
    ensure(visibility.current(job,owner),409);
    const {model,engine,clips}=await rankClips([job],'editor',new Map(metadata.map(m=>[m.id,m])),[],[]);
    ensure(visibility.current(job,owner),409);
    return {model,engine,clips,historyCount:0,opinionCount:0,hiddenFilms:[],filmKey:filmKey(job)};
  }
  async function choices(owner,query,offset,limit){
    // Onboarding uses the whole movie catalogue, including titles without video.
    // Search can explicitly find hidden films in the main catalogue. Here we
    // exclude them, even with a query. Never let a stale click re-like them.
    const view=await snapshot(owner,{mixed:true,profileOnly:true});
    const {items,total,available,catalogSize}=await view.page({query,offset,limit,picker:true});
    view.checkGrants();
    view.checkHidden();
    const current=new Set(manual(owner).map(v=>v.id));
    ensure(items.every(m=>!current.has(m.id)),409);
    return {available,catalogSize,total,items:items.map(({id,title,ruTitle,year,genres})=>
      ({id,title,ruTitle,year,genres}))};
  }

  // Run the catalog's real first page twice. No film impressions, feed cursors,
  // selections or engagement events are created by this comparison.
  async function preview(owner,proposed){
    const before=manual(owner).map(({id,weight})=>({id,weight}));
    const existing=new Set(before.map(s=>s.id));
    const hidden=new Set(visibility.hidden(owner).map(row=>row.filmKey));
    ensure(proposed.every(v=>!existing.has(v.id)&&!hidden.has('movie:'+v.id)),409);
    // writeOpinions inserts in selection order. The most recent row goes first
    // when multiple rows are written within the same millisecond.
    const after=[...proposed.toReversed(),...before].slice(0,MAX_MOVIE_SIGNALS);
    const loadView=votes=>snapshot(owner,{profileOnly:true,votes});
    const views=await pair(()=>loadView(before),()=>loadView(after));
    const pages=await pair(()=>views[0].page({limit:10}),()=>views[1].page({limit:10}));
    for(const view of views){
      view.checkGrants();
      view.checkHidden();
    }
    const current=manual(owner);
    ensure(current.length===before.length&&current.every((v,i)=>
      v.id===before[i].id&&v.weight===before[i].weight),409);
    const [prior,next]=pages;
    ensure(prior.available&&next.available&&prior.catalogSize===next.catalogSize);
    const ranks=new Map(prior.items.map((m,i)=>[m.id,i+1]));
    const items=next.items.map(({id,title,ruTitle,year,genres})=>
      ({id,title,ruTitle,year,genres,previousPosition:ranks.get(id)??null}));
    return {items,entered:items.filter(m=>m.previousPosition===null).length};
  }

  async function directory(owner,ids,limit,period={},reference=null){
    const view=await snapshot(owner,{mixed:true,profileOnly:true});
    const filters={since:period.since,until:period.until};
    // Keep the temporary browsing key out of the viewer's preferences.
    // The ranker first selects candidates, then applies any real profile
    // to that restricted list. An anonymous viewer keeps the first order.
    const shortlist=reference&&await client.movies({...filters,signals:[{id:reference,weight:1}],
      eligibleIds:ids,blockedIds:[reference],limit:32});
    const result=shortlist&&(!view.signals.length||!shortlist.items.length)
      ? {...shortlist,items:shortlist.items.slice(0,limit)}
      : await view.page({...filters,directory:shortlist?shortlist.items.map(m=>m.id):ids,limit,offset:0});
    view.checkGrants();
    view.checkHidden();
    return {...result,signals:view.signals};
  }
  return {catalog,feed,gallery,editor,directory,choices,preview};
}
