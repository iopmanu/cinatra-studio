import {filmKey,visibleScenes} from './visibility.mjs';
import {candidate} from './ranker.mjs';
import {movieProfile} from './catalog.mjs';
import {MAX_EXCLUSIONS} from './pages.mjs';

const unique=values=>[...new Set(values.filter(Boolean))];
const ensure=(value,status=503)=>{
  if(!value)throw Object.assign(new Error(status===409?'Медиатека изменилась. Обновите страницу.':'Не удалось собрать выдачу.'),{status});
};

// A request-scoped snapshot. Only accessible footage contributes features or poster URLs.
// The global and playable lanes share the full profile but use different candidate sets.
export function createDiscovery({client,visibility,history,manual,load}){
  function snapshot(owner,{personal=true,mixed=false,focus=null,paging}={}){
    const events=history(owner),votes=manual(owner);
    const recent=personal?events:[];
    const opinions=personal?votes:[];
    let hiddenFilms=mixed?visibility.hidden(owner):[];
    const hidden=new Set(hiddenFilms.map(f=>f.filmKey));
    let jobs=visibility.library(owner,mixed);
    if(focus)jobs=[...jobs.filter(j=>j.id!==focus.id),focus];
    const signals=movieProfile(votes,events,new Map(jobs.map(j=>[j.id,j.sourceId])));
    jobs=jobs.filter(j=>!hidden.has(filmKey(j)));
    const eligible=unique(jobs.map(j=>j.sourceId));
    const mode=personal?'personal':'popular';
    const fetchPage=({query='',genre='',offset=0,limit=60,onlyClips=false,channel}={})=>client.movies({
      query,genre,offset,limit,mode,signals,channel,eligibleIds:onlyClips?eligible:undefined});
    // The catalog and shelf share both requests for unfiltered home pages.
    const global=fetchPage();
    const playable=fetchPage({onlyClips:true});
    const metadata=client.lookupMovies([...eligible,...signals.map(s=>s.id)]);
    async function page(filters){
      if(!filters.query&&!filters.genre&&!filters.channel&&filters.offset===0){
        const data=await (filters.onlyClips?playable:global);
        return {...data,items:data.items.slice(0,filters.limit)};
      }
      return fetchPage(filters);
    }
    async function rank(){
      const [all,available,details]=await Promise.all([global,playable,metadata]);
      const allowed=new Set(eligible);
      const ordered=available.items.map(m=>m.id);
      for(let i=60;i<available.total;i+=60){
        const next=await fetchPage({onlyClips:true,offset:i});
        ordered.push(...next.items.map(m=>m.id));
      }
      // Sparse coverage must not empty discovery. The playable-only ranking
      // fills every remaining slot after the overlap with the global head.
      const movieOrder=unique([...all.items.map(m=>m.id).filter(id=>allowed.has(id)),...ordered]);
      const films=new Map(details.map(m=>[m.id,m]));
      const preferences=opinions.map(({id,weight})=>({id,weight,genres:films.get(id)?.genres??[]}));
      const valid=jobs.filter(j=>visibility.current(j,owner));
      // Hidden jobs are already absent from the candidates. Pass the current
      // block list too, never the cursor, viewer identity or authorization.
      const window=paging?{...paging,blockedGroups:[...hidden].slice(0,MAX_EXCLUSIONS),focus:focus?.id??null}:undefined;
      const ranked=await rankClips(valid,'feed',films,recent,preferences,movieOrder,[],window);
      ensure(valid.every(j=>visibility.current(j,owner)),409);
      if(mixed){
        hiddenFilms=visibility.hidden(owner);
        const nowHidden=new Set(hiddenFilms.map(f=>f.filmKey));
        ensure(nowHidden.size===hidden.size&&[...hidden].every(key=>nowHidden.has(key)),409);
      }
      const {slate,clips,model,engine,sources}=ranked;
      const first=new Map();
      for(const clip of clips)if(!first.has(clip.jobId))first.set(clip.jobId,clip);
      // The source shelf and funnel cover the entire slate, including films
      // whose first clip belongs to a different page.
      const showcase=valid.filter(j=>first.has(j.id)||(paging&&sources.has(filmKey(j)))).map(j=>{
        const clip=first.get(j.id);
        const source=sources.get(filmKey(j));
        return {jobId:j.id,title:j.title,sourceId:j.sourceId||null,poster:clip?.poster,src:clip?.src,
          clipTitle:clip?.title,clipId:clip?.id,sourceRank:source.sourceRank,reason:source.sourceReason,
          count:visibleScenes(j,load(j.id)).length,shared:!!j.shared,
          private:!!j.publication&&j.publication.state!=='live',credit:j.credit||null,url:j.url||null};
      }).sort((a,b)=>a.sourceRank-b.sourceRank);
      const personalized=personal&&(preferences.length>0||ranked.historyUsed>0||signals.length>0);
      const videoRanking={sources:showcase.length,films:slate.sources.length,scenes:ranked.page?.total??clips.length,
        shortlist:slate.shortlist,finalists:slate.finalists,selected:slate.selected,personalized};
      return {clips,model,engine,showcase,videoRanking,...(paging?{page:ranked.page}:{}),
        funnel:{...all.retrieval,...videoRanking},historyCount:recent.length,opinionCount:opinions.length,hiddenFilms};
    }
    return {page,rank,metadata,signals};
  }

  async function rankClips(jobs,mode,films,recent,preferences,movieOrder,context=[],page){
    const mapping=new Map(),models=new Set(),input=[];
    for (const original of jobs){
      const film=films.get(original.sourceId);
      const job=film?{...original,source:{...film,score:film.sourceScore}}:original;
      const a=load(job.id);
      models.add(a.engine);
      for(const c of visibleScenes(job,a)){
        const features=candidate(job,c,mode);
        mapping.set(features.id,{job,c,features});
        input.push(features);
      }
    }
    const empty={sources:[],selected:0,shortlist:0,finalists:0};
    if(!input.length)return {clips:[],model:'',engine:'',slate:empty,sources:new Map(),historyUsed:0,
      page:page?{total:0,hasMore:false}:undefined};
    const result=await client.scenes(mode,input,recent,preferences,{movieOrder,context,page});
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
    const clips=result.items.map(({id,score,reason,affinity,seen,selected,disliked})=>{
      const {job,features,c}=mapping.get(id);
      const src='/media/'+job.id+'/'+c.id,key=filmKey(job);
      const sceneRank=(positions.get(key)??0)+1;
      positions.set(key,sceneRank);
      if(mode==='feed')ensure(sources.has(key));
      return {id:c.id,start:c.start,end:c.end,quality:c.quality,appeal:c.appeal,sourceScore:features.sourceScore,
        selected,disliked,affinity,seen,shared:!!job.shared,filmKey:key,jobId:job.id,jobTitle:job.title,movieId:features.movieId,
        credit:job.credit||null,url:job.url||null,title:c.title,reason:c.reason,features:c.features,
        score,rankReason:reason,src:src+'.mp4',poster:src+'.jpg',sceneRank,...sources.get(key)};
    });
    return {model:[...models].join(', '),engine:result.engine,clips,slate,sources,page:result.page,
      historyUsed:recent.filter(e=>mapping.has(e.jobId+':'+e.clipId)).length};
  }

  async function catalog(owner,filters){
    // Even in the neutral comparison, the two lists exclude the same manual votes.
    const view=snapshot(owner,{personal:filters.mode==='personal'});
    const [data,ranked,metadata]=await Promise.all([view.page(filters),view.rank(),view.metadata]);
    const {showcase,videoRanking}=ranked;
    const available=new Set(showcase.map(j=>j.sourceId).filter(Boolean));
    const byId=new Map(metadata.map(m=>[m.id,m]));
    const profile=view.signals.filter(s=>byId.has(s.id)).map(s=>({...byId.get(s.id),...s}));
    if(filters.onlyClips)data.items=data.items.filter(m=>available.has(m.id));
    return {...data,mode:filters.mode,profile,showcase,videoRanking,clipsTotal:data.available?available.size:0};
  }

  async function feed(owner,focus=null,paging){
    const result=await snapshot(owner,{mixed:true,focus,paging}).rank();
    const {showcase,videoRanking,...payload}=result;
    if(!focus)return payload;
    const examples=new Set(visibility.listJobs(owner).filter(j=>j.demo&&!j.studioOnly).map(j=>j.id));
    return {...payload,clips:result.clips.filter(c=>c.jobId===focus.id),filmKey:filmKey(focus),
      sourceOrder:showcase.filter(j=>examples.has(j.jobId))};
  }

  async function gallery(owner,movieId,personal){
    const all=visibility.library(owner);
    const jobs=all.filter(j=>j.sourceId===movieId);
    if(!jobs.length)return {movieId,clips:[],personalized:false};
    const recent=personal?history(owner):[],opinions=personal?manual(owner):[];
    const watched=new Set(recent.map(e=>e.jobId+':'+e.clipId));
    const rated=new Set(opinions.map(m=>m.id));
    const films=new Map((await client.lookupMovies([movieId,...rated])).map(m=>[m.id,m]));
    const preferences=opinions.map(({id,weight})=>({id,weight,genres:films.get(id)?.genres??[]}));
    // Bound cross-film references independently of library size. They can inform
    // visual matching but are never candidates in a film-specific response.
    const context=new Map(),anchors=new Map();
    for(const j of all){
      if(j.sourceId===movieId||!visibility.current(j,owner)||(!rated.has(j.sourceId)&&!recent.some(e=>e.jobId===j.id)))continue;
      for(const c of visibleScenes(j,load(j.id))){
        const f=candidate(j,c,'feed');
        if(watched.has(f.id))context.set(f.id,f);
        if(!rated.has(j.sourceId))continue;
        const prior=anchors.get(j.sourceId);
        const strength=x=>.55*x.appeal+.25*x.quality;
        if(!prior||strength(f)>strength(prior)||strength(f)===strength(prior)&&f.id<prior.id)anchors.set(j.sourceId,f);
      }
    }
    for(const f of anchors.values())if(context.size<80)context.set(f.id,f);
    ensure(jobs.every(j=>visibility.current(j,owner)),409);
    const result=await rankClips(jobs,'feed',films,recent,preferences,[movieId],[...context.values()]);
    ensure(jobs.every(j=>visibility.current(j,owner)),409);
    return {movieId,clips:result.clips,personalized:personal&&!!(result.historyUsed||result.clips.some(c=>c.affinity!==0))};
  }

  async function editor(owner,job){
    const metadata=await client.lookupMovies([job.sourceId]);
    ensure(visibility.current(job,owner),409);
    const {model,engine,clips}=await rankClips([job],'editor',new Map(metadata.map(m=>[m.id,m])),[],[]);
    ensure(visibility.current(job,owner),409);
    return {model,engine,clips,historyCount:0,opinionCount:0,hiddenFilms:[],filmKey:filmKey(job)};
  }
  return {catalog,feed,gallery,editor};
}
