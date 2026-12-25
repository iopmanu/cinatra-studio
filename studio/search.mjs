import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {candidate} from './ranker.mjs';
import {filmKey,visibleScenes} from './visibility.mjs';

const fault=(status,message)=>Object.assign(new Error(message),{status});
const unavailable=()=>fault(503,'Поиск по описанию временно недоступен. Выберите фильм или повторите позже.');
const stale=()=>fault(409,'Библиотека изменилась. Повторите поиск.');
const validId=id=>typeof id==='string'&&/^[a-z0-9-]{1,64}$/.test(id);

// One read-only local encoder. Never store the raw query, put it on a
// command line or log it. A dead worker cannot desynchronize later responses.
export function createEncoder({folder,python='python3',launch=spawn,timeout=12000,directoryRevision}={}){
  const format=directoryRevision?/^[A-Za-z0-9+/]{1195}=$/:/^[A-Za-z0-9+/]{683}=$/;
  let child,ready=false,closed=false,retryAt=0;
  const waiting=[];
  function fail(proc){
    if(proc!==child)return;
    child=null;
    ready=false;
    retryAt=Date.now()+5000;
    if(proc?.pid)proc.kill('SIGKILL');
    for(const task of waiting.splice(0)){
      clearTimeout(task.timer);
      task.reject(unavailable());
    }
  }
  function start(){
    const proc=launch(python,['-B',join(import.meta.dirname,directoryRevision?'public_search.py':'semantic.py'),'--serve','--models',folder],{
      stdio:['pipe','pipe','ignore'],
      env:{...process.env,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',TOKENIZERS_PARALLELISM:'false'}
    });
    child=proc;
    ready=false;
    const lost=()=>fail(proc);
    for(const emitter of [proc,proc.stdin,proc.stdout])emitter.on('error',lost);
    proc.once('close',lost);
    const lines=createInterface({input:proc.stdout,crlfDelay:Infinity});
    lines.on('error',lost);
    lines.on('line',line=>{
      if(child!==proc)return;
      let response;
      try{response=JSON.parse(line)}catch{return fail(proc)}
      if(!ready){
        if(response?.ready!==true||(directoryRevision&&response.revision!==directoryRevision))return fail(proc);
        ready=true;
        return;
      }
      if(!waiting.length||typeof response?.vector!=='string'||!format.test(response.vector))
        return fail(proc);
      const task=waiting.shift();
      clearTimeout(task.timer);
      task.resolve(response.vector);
    });
  }
  async function encode(text){
    if(!folder||closed||retryAt>Date.now())throw unavailable();
    if(waiting.length>=24)throw fault(429,'Сейчас много запросов. Повторите поиск через несколько секунд.');
    if(!child){
      try{start()}catch{
        if(child)fail(child);
        retryAt=Date.now()+5000;
        throw unavailable();
      }
    }
    const proc=child;
    return new Promise((resolve,reject)=>{
      waiting.push({resolve,reject,timer:setTimeout(()=>fail(proc),timeout)});
      proc.stdin.write(JSON.stringify(text)+'\n');
    });
  }
  function status(){
    if(!folder||closed)return 'off';
    if(retryAt>Date.now())return 'unavailable';
    return ready?'ready':child?'starting':'cold';
  }
  return {encode,get configured(){return !!folder&&!closed&&retryAt<=Date.now()},status,stop(){
    closed=true;
    if(child)fail(child);
  }};
}

// Explicit library search may find previously viewed items. Automatic
// recommendations and the "similar" action suppress shown IDs for 24 hours.
// Only an explicit editor search may traverse a private project.
export function createSearch({client,encoder,visibility,load,shown=()=>[]}){
  async function find(owner,body){
    const {query,jobId,like,episodes=false}=body??{};
    const anchor=like!=null;
    if(typeof episodes!=='boolean'||(episodes&&(anchor||jobId!=null)))throw fault(400,'Выберите один режим поиска.');
    if(jobId!=null&&(!validId(jobId)||anchor))throw fault(400,'Проверьте видео для поиска.');
    if(anchor){
      if(query!=null||!validId(like.jobId)||typeof like.id!=='string'||!/^c\d{2,4}$/.test(like.id))
        throw fault(400,'Выберите сцену.');
    }else if(typeof query!=='string'||query.trim().length<2||query.length>240||!/[\p{L}\p{N}]/u.test(query)){
      throw fault(400,'Опишите сцену в 2–240 символах.');
    }
    const vector=anchor?undefined:await encoder.encode(query.trim());
    const ref=anchor?like.jobId+':'+like.id:undefined;
    const mode=jobId?'moments':anchor?'similar':episodes?'sources':'library';
    const blocked=new Set(visibility.hidden(owner).map(x=>x.filmKey));
    const seen=new Set(anchor?shown(owner):[]);
    const jobs=jobId?[visibility.getJob(owner,jobId)]:visibility.library(owner,true).filter(j=>!blocked.has(filmKey(j)));
    if(jobId&&jobs[0]?.status!=='ready')throw fault(404,'Видео недоступно.');
    const mapping=new Map(),input=[];
    for(const job of jobs){
      for(const clip of visibleScenes(job,load(job.id))){
        const id=job.id+':'+clip.id;
        if((id!==ref&&seen.has(id))||!clip.videoEmbedding?.length)continue;
        const row=candidate(job,clip,'feed');
        // Language and private notes are never used as candidate features.
        row.text='';
        input.push(row);
        mapping.set(id,{job,clip});
      }
    }
    if(anchor&&!mapping.has(ref))throw fault(404,'Сцена недоступна.');
    const limit=jobId?128:18;
    if(input.length>4096)throw fault(503,'Слишком много доступных сцен. Откройте поиск в отдельном видео.');
    if(!input.length)return {items:[],more:false,scenes:0,mode};
    const data=await client.search({mode,anchor:ref,vector,candidates:input,limit});
    if(jobs.some(j=>!visibility.current(j,owner)))throw stale();
    if(!jobId){
      const current=new Set(visibility.hidden(owner).map(x=>x.filmKey));
      if(current.size!==blocked.size||[...current].some(k=>!blocked.has(k)))throw stale();
    }
    const recent=anchor?new Set(shown(owner)):null;
    const distinct=new Set();
    const items=data.items.map(hit=>{
      const row=mapping.get(hit.id);
      if(!row||recent?.has(hit.id))throw stale();
      const {job,clip}=row,key=filmKey(job);
      const group=jobId?hit.id:episodes?job.id:key;
      if(distinct.has(group)||anchor&&filmKey(mapping.get(ref).job)===key)throw stale();
      distinct.add(group);
      const path='/media/'+job.id+'/'+clip.id;
      return {id:clip.id,jobId:job.id,title:clip.title,jobTitle:job.title,
        start:clip.start,end:clip.end,sourceStartSec:job.sourceStartSec??0,score:hit.score,evidence:hit.evidence,
        movieId:job.sourceId??null,editable:!!job.demo||!!jobId||!job.shared,poster:path+'.jpg',src:path+'.mp4',
        ...(job.demo&&job.credit?{credit:job.credit}:{})};
    });
    return {items,more:data.more,scenes:input.length,mode};
  }
  return {find};
}
