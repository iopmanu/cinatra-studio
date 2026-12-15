import {createServer} from 'node:http';
import {finished} from 'node:stream/promises';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream, existsSync, readFileSync, mkdirSync, rmSync, statSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomBytes, randomUUID,createHash} from 'node:crypto';
import {resolve,join,extname} from 'node:path';
import {createVisibility,filmKey,visibleScenes,allows} from './visibility.mjs';
import {prepareDraft} from './draft.mjs';
import {speechEnabled,transcribe} from './speech.mjs';
import {renderPromo} from './promo.mjs';
import {candidate,createRanker} from './ranker.mjs';
import {eventTypes,movieProfile,activeSelections} from './catalog.mjs';

const env=process.env, base=import.meta.dirname;
const storage=resolve(env.STUDIO_DIR || join(base,'.data'));
const demo=resolve(env.STUDIO_DEMO || join(base,'demo'));
const rank=env.RANK_URL || 'http://127.0.0.1:8791';
const client=createRanker(rank);
const library=resolve(env.STUDIO_SHOWCASE||join(base,'showcase'));
const samples=new Map();
const manifest=join(library,'manifest.json');
if(existsSync(manifest)){
  const items=JSON.parse(readFileSync(manifest,'utf8'));
  if(!Array.isArray(items)||items.length>50)throw new Error('Bad sample manifest');
  for(const m of items){
    if(!/^[a-z][a-z0-9-]{0,30}$/.test(m.id)||m.id==='demo'||samples.has(m.id)
       ||(m.sourceId!=null&&!/^[1-9][0-9]{0,9}$/.test(m.sourceId))||!m.title||!m.credit||!/^https:\/\//.test(m.url))
      throw new Error('Invalid film manifest entry');
    samples.set(m.id,{id:m.id,title:m.title,description:m.description,studioOnly:m.studioOnly===true,sourceId:m.sourceId?String(m.sourceId):null,
      credit:m.credit,url:m.url,demo:true,status:'ready',progress:100});
  }
}
const day=86400000, maxBytes=80*1024*1024;
mkdirSync(storage,{recursive:true,mode:0o700});
const db=new DatabaseSync(join(storage,'studio.sqlite'));
db.exec(
 'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;'+
 'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);'+
 'CREATE TABLE IF NOT EXISTS events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT);'+
 'CREATE INDEX IF NOT EXISTS own_events ON events(owner,at DESC);'+
 'CREATE TABLE IF NOT EXISTS opinions(owner TEXT, movie TEXT, weight INTEGER, at INTEGER, PRIMARY KEY(owner,movie));'+
 'CREATE TABLE IF NOT EXISTS feedback(at INTEGER,difficulty TEXT,comment TEXT,selected INTEGER);'
);
const query=sql=>db.prepare(sql);
const save=(id,meta)=>query('UPDATE jobs SET meta=? WHERE id=?').run(JSON.stringify(meta),id);
const cleanText=(s,n=180)=>String(s??'').replace(/[\x00-\x1f]/g,' ').trim().slice(0,n);
const analyses=new Map();
function folder(id){return id==='demo'?demo:join(samples.has(id)?library:storage,id)}
for(const [id,meta] of samples){
  const dir=folder(id);
  const a=load(id);
  if(!a.clips.length||!a.clips.every(c=>/^c\d+$/.test(c.id)&&['.jpg','.mp4'].every(ext=>existsSync(join(dir,c.id+ext)))))
    throw new Error('Missing clips for '+id);
  Object.assign(meta,{duration:a.duration,count:a.clips.length});
}
function load(id) {
  if (!analyses.has(id)) {
    if (analyses.size>=64) analyses.delete(analyses.keys().next().value);
    analyses.set(id,JSON.parse(readFileSync(join(folder(id),'analysis.json'),'utf8')));
  }
  return analyses.get(id);
}
function demoMeta(){
  if(!existsSync(join(demo,'analysis.json'))) return null;
  const m=load('demo');
  return {id:'demo',title:env.DEMO_TITLE || 'Земля с орбиты',description:'Демонстрационный материал',demo:true,
    credit:'Съёмка с МКС · Earth Science and Remote Sensing Unit, NASA Johnson Space Center',url:'https://eol.jsc.nasa.gov/',
    status:'ready',progress:100,count:m.clips.length,duration:m.duration};
}
function examples(){
  const first=demoMeta();
  return new Map(first?[[first.id,first],...samples]:samples);
}
const visibility=createVisibility(db,examples,{delayMs:Number(env.PUBLICATION_DELAY_MS||60000)});
const {getJob,listJobs,viewerJob}=visibility;
function purge(id) {
  analyses.delete(id);
  visibility.drop(id);
  query('DELETE FROM events WHERE jobId=?').run(id);
  query('DELETE FROM jobs WHERE id=?').run(id);
  rmSync(folder(id),{recursive:true,force:true});
}
function expire(){
  visibility.expire();
  const now=Date.now();
  for(const {id} of query('SELECT id FROM jobs WHERE at<?').all(now-day))purge(id);
  query('DELETE FROM events WHERE at<?').run(now-7*day);
  query('DELETE FROM opinions WHERE at<?').run(now-7*day);
  query('DELETE FROM feedback WHERE at<?').run(now-30*day);
}
expire();
setInterval(expire,600000).unref();
for(const row of query('SELECT * FROM jobs').all()){
  const meta=JSON.parse(row.meta);
  if(['pending','processing'].includes(meta.status)){
    save(row.id,{...meta,status:'error',error:'Обработка прервалась. Загрузите видео ещё раз.'});
    rmSync(join(folder(row.id),'original'),{force:true});
  }
}
function ensure(ok,status,message){
  if(!ok)throw Object.assign(new Error(message),{status});
}
const jobs=[];
let active=false,receiving=0;
async function work(){
  if(active || !jobs.length)return;
  active=true;
  const meta=jobs.shift(), dir=folder(meta.id),input=join(dir,'original'), start=Date.now();
  meta.status='processing'; meta.progress=10; save(meta.id,meta);
  try{
    const args=[join(base,'analyze.py'),input,dir,'--title='+meta.title,
      '--description='+[meta.description,meta.source?.title,...(meta.source?.genres||[])].filter(Boolean).join(' ')];
    await new Promise((ok,fail)=>{
      const child=spawn(env.PYTHON||'python3',args,{stdio:['ignore','ignore','pipe'],detached:true});
      let err='';
      child.stderr.on('data',chunk=>{err=(err+chunk).slice(-1500);});
      const timer=setTimeout(()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}},300000);
      const progress=setInterval(()=>{
        const count=Array.from({length:12},(_,idx)=>join(dir,'c'+String(idx+1).padStart(2,'0')+'.jpg')).filter(existsSync).length;
        if(count){meta.progress=10+7*count;save(meta.id,meta)}
      },1000);
      child.once('close',()=>clearInterval(progress));
      child.once('error',e=>{clearTimeout(timer);fail(e)});
      child.once('close',code=>{clearTimeout(timer);if(code===0)ok();else fail(new Error(err || 'Timeout'))});
    });
    const a=load(meta.id);
    ensure(a.clips?.length && a.clips.every(c=>/^c\d+$/.test(c.id) && c.start>=0 && c.end>c.start
        && existsSync(join(dir,c.id+'.mp4')) && existsSync(join(dir,c.id+'.jpg'))),422,'Нет сцен');
    Object.assign(meta,{progress:100,status:'ready',count:a.clips.length,duration:a.duration,
      elapsedMs:Date.now()-start});
  }catch(e){
    console.warn('analysis failed',meta.id, e.message.slice(-300));
    Object.assign(meta,{progress:0,status:'error',error:'Не удалось обработать файл. Проверьте формат и длительность (6–180 секунд) или выберите другое видео.'});
  }finally{
    rmSync(input,{force:true}); save(meta.id,meta);active=false;void work();
  }
}
async function readBody(req,limit){
  ensure(Number(req.headers['content-length']||0)<=limit,413,'Файл слишком большой.');
  const chunks=[];let received=0;
  for await (const chunk of req){
    received+=chunk.length;ensure(received<=limit,413,'Превышен размер загрузки.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function json(req,limit=8192){
  ensure(req.headers['content-type']?.startsWith('application/json'),415,'Нужен JSON.');
  const data=await readBody(req,limit);
  try {return JSON.parse(data)||{}}catch{ensure(false,400,'Ошибка JSON.')}
}
async function upload(req,owner){
  ensure(receiving<2 && jobs.length<4,429,'Сервис занят. Повторите позже.');
  ensure(query('SELECT COUNT(*) AS n FROM jobs WHERE owner=?').get(owner).n<12,429,'Сначала удалите старые загрузки.');
  ensure(query('SELECT COUNT(*) AS n FROM jobs').get().n<60,429,'Хранилище заполнено.');
  const content=req.headers['content-type'];
  ensure(content?.startsWith('multipart/form-data'),415,'Нужна форма с видео.');
  receiving++;
  try{
    const buf=await readBody(req,maxBytes+65536);
    let form;
    try{form=await new Response(buf,{headers:{'content-type':content}}).formData()}
    catch{ensure(false,400,'Ошибка чтения формы.')}
    const f=form.get('video');
    ensure(f?.size && /\.(mp4|webm|mov)$/i.test(f.name),400,'Нужен файл MP4, WebM или MOV.');
    ensure(f.size<=maxBytes,413,'Размер видео превышает 80 МБ.');
    const sourceId=cleanText(form.get('sourceId'),32);
    ensure(!sourceId||/^\d{1,10}$/.test(sourceId),400,'Нужен числовой MovieLens ID.');
    const source=sourceId?await client.source(sourceId):null;
    ensure(!sourceId||source,400,'Фильм не найден в каталоге. Проверьте привязку.');
    const id=randomUUID();
    const meta={id,title:cleanText(form.get('title'),100)||cleanText(f.name,100),
      description:cleanText(form.get('description'),600),demo:false,sourceId,source,
      status:'pending',progress:0};
    const dir=folder(id);mkdirSync(dir,{mode:0o700});
    await writeFile(join(dir,'original'),new Uint8Array(await f.arrayBuffer()),{mode:0o600});
    query('INSERT INTO jobs VALUES(?,?,?,?)').run(id,owner,Date.now(),JSON.stringify(meta));
    jobs.push(meta);void work();
    return {id};
  }finally{receiving--}
}
function history(owner){
  return query('SELECT at,jobId,clipId,type FROM events WHERE owner=? AND at>? ORDER BY at DESC, rowid DESC LIMIT 80')
    .all(owner,Date.now()-7*day);
}
function manual(owner){
  return query('SELECT movie AS id,weight FROM opinions WHERE owner=? AND at>? ORDER BY at DESC,rowid DESC LIMIT 80')
    .all(owner,Date.now()-7*day);
}
async function discover(owner,params){
  const genre=cleanText(params.get('genre'),40),search=cleanText(params.get('q'),100);
  const mode=params.get('mode')??'personal',limit=Number(params.get('limit')??24),offset=Number(params.get('offset')??0);
  ensure(['personal','popular'].includes(mode)&&Number.isInteger(limit)&&limit>=1&&limit<=60
    &&Number.isInteger(offset)&&offset>=0&&offset<=10000,400,'Проверьте режим и размер страницы.');
  const jobs=visibility.library(owner);
  const eligible=[...new Set(jobs.map(j=>j.sourceId).filter(Boolean))];
  const onlyClips=params.get('onlyClips')==='1';
  const signals=movieProfile(manual(owner),history(owner),new Map(jobs.map(j=>[j.id,j.sourceId])));
  const [data,metadata]=await Promise.all([
    client.movies({query:search,genre,signals,mode,limit,offset,eligibleIds:onlyClips?eligible:undefined}),client.lookupMovies(signals.map(s=>s.id))
  ]);
  const byId=new Map(metadata.map(m=>[m.id,m]));
  const profile=signals.filter(s=>byId.has(s.id)).map(s=>({...byId.get(s.id),...s}));
  const showcase=jobs.filter(j=>visibility.current(j,owner)).map(j=>{
    const scenes=visibleScenes(j,load(j.id)),poster=scenes[Math.floor(scenes.length/2)];
    const url='/media/'+j.id+'/'+poster.id;
    return {jobId:j.id,title:j.title,sourceId:j.sourceId||null,poster:url+'.jpg',src:url+'.mp4',
      count:scenes.length,shared:!!j.shared,private:!!j.publication&&j.publication.state!=='live',credit:j.credit||null,url:j.url||null};
  });
  const available=new Set(showcase.map(j=>j.sourceId).filter(Boolean));
  if(onlyClips)data.items=data.items.filter(m=>available.has(m.id));
  return {...data,mode,profile,showcase,clipsTotal:data.available?available.size:0};
}
async function getClips(jobs,owner,mode){
  const recent=mode==='feed'?history(owner):[];
  const hiddenFilms=mode==='feed'?visibility.hidden(owner):[];
  const hidden=new Set(hiddenFilms.map(f=>f.filmKey));
  const opinions=mode==='feed'?manual(owner):[];
  const preferences=opinions.map(({id,weight})=>({id,weight,genres:[]}));
  const metadata=await client.lookupMovies([...jobs.map(j=>j.sourceId),...opinions.map(m=>m.id)]);
  const films=new Map(metadata.map(m=>[m.id,m]));
  for(const p of preferences)p.genres=films.get(p.id)?.genres??[];
  const input=[], mapping=new Map(),models=new Set();
  for (const original of jobs) {
    if(hidden.has(filmKey(original))||!visibility.current(original,owner))continue;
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
  if (!input.length) return {model:'',engine:'',clips:[],historyCount:recent.length,opinionCount:opinions.length,hiddenFilms};
  const result=await client.scenes(mode,input,recent,preferences);
  const permitted=new Set(jobs.filter(j=>visibility.current(j,owner)).map(j=>j.id));
  const clips=result.items.filter(item=>permitted.has(mapping.get(item.id).job.id)).map(({id,score,reason,affinity,seen,selected,disliked})=>{
    const {job,features,c}=mapping.get(id);
    const src='/media/'+job.id+'/'+c.id;
    return {id:c.id,start:c.start,end:c.end,quality:c.quality,appeal:c.appeal,sourceScore:features.sourceScore,
      selected,disliked,affinity,seen,shared:!!job.shared,filmKey:filmKey(job),jobId:job.id,jobTitle:job.title,movieId:features.movieId,
      credit:job.credit||null,url:job.url||null,title:c.title,reason:c.reason,features:c.features,
      score,rankReason:reason,src:src+'.mp4',poster:src+'.jpg'};
  });
  return {model:[...models].join(', '),engine:result.engine,historyCount:recent.length,
    opinionCount:opinions.length,clips,hiddenFilms};
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.jpg':'image/jpeg',
  '.srt':'application/x-subrip; charset=utf-8','.vtt':'text/vtt; charset=utf-8','.csv':'text/csv; charset=utf-8','.mp4':'video/mp4','.gif':'image/gif','.zip':'application/zip','.svg':'image/svg+xml','.woff2':'font/woff2','.webp':'image/webp'};
function sendFile(req,res,path){
  ensure(existsSync(path)&&statSync(path).isFile(),404,'Нет файла.');
  const size=statSync(path).size;
  let start=0,end=size-1;
  const headers={'content-type':mime[extname(path)]||'application/octet-stream','accept-ranges':'bytes'};
  if(req.headers.range){
    const m=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    ensure(m,416,'Неверный диапазон.');
    start=Number(m[1]);end=m[2]?Math.min(end,Number(m[2])):end;
    ensure(start<=end,416,'Диапазон за пределами файла.');
    headers['content-range']='bytes '+start+'-'+end+'/'+size;
  }
  headers['content-length']=end-start+1;
  res.writeHead(req.headers.range?206:200,headers);
  if(req.method==='HEAD')return res.end();
  const stream=createReadStream(path,{start,end});
  res.once('close',()=>stream.destroy());
  stream.on('error',()=>res.destroy()).pipe(res);
}
// Bound CPU and RAM for interactive exports independently of the upload queue.
const exporting=new Set();
async function sendPromo(req,res,owner,jobId){
  const {cuts}=await json(req);
  const job=getJob(owner,jobId);
  ensure(job,404,'Нет такой загрузки.');
  ensure(job.status==='ready',409,'Подождите завершения анализа.');
  ensure(!exporting.has(owner),429,'Промо уже собирается. Дождитесь окончания экспорта.');
  ensure(exporting.size<2,429,'Оба места для сборки заняты. Повторите через минуту.');
  exporting.add(owner);
  const controller=new AbortController();
  const disconnect=()=>controller.abort();
  res.once('close',disconnect);
  try{
    const {data,durationMs}=await renderPromo({cuts,clips:load(jobId).clips,folder:folder(jobId),signal:controller.signal});
    if(res.destroyed)return;
    ensure(getJob(owner,jobId)?.status==='ready',404,'Видео уже удалено.');
    res.writeHead(200,{'content-type':'video/mp4','content-length':data.length,
      'content-disposition':'attachment; filename="cinatra-promo.mp4"',
      'x-promo-duration-ms':String(durationMs)});
    res.end(data);
    // A slow download still owns its output buffer. Keep the slot until it drains.
    try{await finished(res,{cleanup:true})}catch(err){if(!res.destroyed)throw err}
  }finally{
    res.off('close',disconnect);
    exporting.delete(owner);
  }
}
const server=createServer(async(req,res)=>{
  function reply(value,status=200){
    res.writeHead(status,{'content-type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(value));
  }
  try{
    const url=new URL(req.url,'http://studio.local'),route=url.pathname;
    res.setHeader('cache-control','private, no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('content-security-policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'");
    const method=req.method, read=method==='GET'||method==='HEAD';
    if(!read)ensure(req.headers['sec-fetch-site']!=='cross-site',403,'Недопустимый источник.');
    const token=(req.headers.cookie||'').match(/(?:^|; *)cinatra=([a-f0-9]{48})(?:;|$)/)?.[1] || randomBytes(24).toString('hex');
    const owner=createHash('sha256').update(token).digest('hex');
    if(!req.headers.cookie?.includes('cinatra='+token)){
      const tls=req.headers['x-forwarded-proto']==='https';
      res.setHeader('set-cookie','cinatra='+token+'; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax'+(tls?'; Secure':''));
    }
    if(read && route==='/api/health'){
      let ready=false;
      try{ready=(await fetch(rank+'/health',{signal:AbortSignal.timeout(1800)})).ok}catch{}
      return reply({status:ready?'ok':'degraded',ranker:ready,speech:speechEnabled,demo:!!demoMeta()},ready?200:503);
    }
    if(route==='/api/movies'&&read)return reply(await discover(owner,url.searchParams));
    const titleClips=/^\/api\/movies\/([1-9]\d{0,9})\/clips$/.exec(route);
    if(titleClips&&read){
      const movieId=titleClips[1];
      const available=visibility.library(owner).filter(j=>j.sourceId===movieId);
      const {clips}=await getClips(available,owner,'editor');
      return reply({movieId,clips});
    }
    if(route==='/api/movies/saved' && read){
      const ids=(url.searchParams.get('ids')||'').split(',');
      ensure(ids.length<=100 && new Set(ids).size===ids.length && ids.every(id=>/^[1-9]\d{0,9}$/.test(id)),
        400,'Укажите от одного до ста разных фильмов.');
      return reply({items:await client.lookupMovies(ids)});
    }
    if(route==='/api/movies/similar' && read){
      const id=url.searchParams.get('id');
      ensure(id&&/^[1-9]\d{0,9}$/.test(id),400,'Укажите фильм из каталога.');
      ensure(await client.source(id),404,'Фильм не найден в каталоге.');
      const {items}=await client.movies({similarTo:id,limit:10});
      return reply({items});
    }
    if(route==='/api/movies/signals'&&method==='POST'){
      const {id,weight}=await json(req);
      ensure(typeof id==='string'&&/^[1-9]\d{0,9}$/.test(id)&&[-1,0,1].includes(weight),400,'Проверьте фильм и оценку.');
      if(weight===0)query('DELETE FROM opinions WHERE owner=? AND movie=?').run(owner,id);
      else{
        ensure(await client.source(id),404,'Нет такого фильма.');
        query('INSERT INTO opinions VALUES(?,?,?,?) ON CONFLICT(owner,movie) DO UPDATE SET weight=excluded.weight,at=excluded.at')
          .run(owner,id,weight,Date.now());
        query('DELETE FROM opinions WHERE rowid IN (SELECT rowid FROM opinions WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 80)').run(owner);
      }
      return reply({ok:true});
    }
    if(route==='/api/movies/signals'&&method==='DELETE'){
      db.exec('BEGIN');
      try{
        query('DELETE FROM opinions WHERE owner=?').run(owner);
        visibility.reset(owner);
        query('DELETE FROM events WHERE owner=?').run(owner);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
      return reply({ok:true});
    }
    if(route==='/api/jobs' && read)return reply({jobs:listJobs(owner)});
    if(route==='/api/feed'&&read)return reply(await getClips(visibility.library(owner,true),owner,'feed'));
    if(route==='/api/feed/restore'&&method==='POST'){
      const {filmKey:key}=await json(req);
      visibility.restore(owner,key);
      return reply({ok:true});
    }
    const publication=/^\/api\/jobs\/([a-z0-9-]+)\/publication$/.exec(route);
    if(publication&&['POST','DELETE'].includes(method)){
      const body=method==='POST'?await json(req):null;
      return reply(visibility.changePublication(owner,publication[1],body,load));
    }
    if(route==='/api/jobs' && method==='POST')return reply(await upload(req,owner),202);
    const edit=/^\/api\/jobs\/([a-z0-9-]+)\/(draft|transcribe)$/.exec(route);
    if(edit&&method==='POST'){
      const [,id,action]=edit;
      const job=getJob(owner,id);
      ensure(job,404,'Нет такой загрузки.');
      ensure(job.status==='ready',409,'Подождите завершения анализа.');
      let result;
      if(action==='transcribe'){
        await readBody(req,256);
        result=await transcribe(folder(id),Math.round(job.duration*1000),res);
      }else{
        const data=await json(req,768*1024);
        ensure(getJob(owner,id),404,'Видео уже удалено.');
        const {payload,describe}=prepareDraft(job,load(id).clips,data);
        result=describe(await client.draft(payload));
      }
      if(res.destroyed)return;
      ensure(getJob(owner,id)?.status==='ready',404,'Видео уже удалено.');
      return reply(result);
    }
    const promo=/^\/api\/jobs\/([a-z0-9-]+)\/promo$/.exec(route);
    if(promo && method==='POST')return await sendPromo(req,res,owner,promo[1]);
    const jobUrl=/^\/api\/jobs\/([a-z0-9-]+)(\/clips)?$/.exec(route);
    if(jobUrl){
      const scoped=read&&jobUrl[2]&&url.searchParams.get('mode')==='feed';
      const job=scoped?viewerJob(owner,jobUrl[1]):getJob(owner,jobUrl[1]);
      ensure(job,404,'Нет такой загрузки.');
      if(read && !jobUrl[2])return reply(job);
      if(method==='DELETE' && !jobUrl[2]){
        ensure(!job.demo && ['ready','error'].includes(job.status),409,'Удаление недоступно.');
        purge(job.id);return reply({ok:true});
      }
      ensure(read&&job.status==='ready',409,'Подождите завершения анализа.');
      const result=await getClips([job],owner,scoped?'feed':'editor');
      return reply({...result,filmKey:filmKey(job)});
    }
    if(route==='/api/events'&&method==='DELETE'){
      visibility.reset(owner);
      query('DELETE FROM events WHERE owner=?').run(owner);
      return reply({ok:true});
    }
    if((route==='/api/events'||route==='/api/feedback') && method==='POST'){
      const b=await json(req);
      const job=typeof b.jobId==='string' && (route==='/api/events'?viewerJob:getJob)(owner,b.jobId);
      ensure(job?.status==='ready',404,'Нет такой загрузки.');
      if(route==='/api/events'){
        ensure(!job.shared||allows(job,b.clipId),404,'Нет доступа к клипу.');
        ensure(eventTypes.has(b.type)&&load(job.id).clips.some(c=>c.id===b.clipId),400,'Неизвестное событие или сцена.');
        visibility.record(owner,job,b.clipId,b.type);
      }else{
        ensure(['easy','medium','hard'].includes(b.difficulty),400,'Укажите сложность.');
        const n=activeSelections(history(owner),job.id);
        query('INSERT INTO feedback VALUES(?,?,?,?)').run(Date.now(),b.difficulty,cleanText(b.comment,800),n);
      }
      return reply({ok:true});
    }
    const media=/^\/media\/([a-z0-9-]+)\/(c\d+\.(?:jpg|mp4))$/.exec(route);
    if(read && media){
      ensure(allows(viewerJob(owner,media[1]),media[2].split('.')[0]),404,'Нет доступа к клипу.');
      return sendFile(req,res,join(folder(media[1]),media[2]));
    }
    if (read && ['/feed','/movies'].includes(route)){res.writeHead(302,{location:route+'/'+url.search});return res.end();}
    if (read && env.COURSE_DIR && route==='/course/'){res.writeHead(302,{location:'/course'});return res.end();}
    if(read && env.COURSE_DIR && route==='/demo.html')res.setHeader('content-security-policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:");
    if(read && env.COURSE_DIR && ['/orbit-ru.mp4','/orbit-ru.srt','/earth.srt','/sintel.vtt','/draft.mp4','/draft.csv','/promo.mp4','/promo.csv','/demo.html','/demo.gif','/CINATRA.zip','/course/','/course','/demo.mp4','/semester.zip','/catalog.mp4','/defense.mp4','/studio.zip'].includes(route)){
      return sendFile(req,res,join(env.COURSE_DIR,route.startsWith('/course')?'index.html':route.slice(1)));
    }
    if(read && /^\/(?:(?:feed|movies)\/)?(?:[\w-]+\.(?:js|css|html|svg|webp|woff2))?$/.test(route)){
      const root=route.startsWith('/feed/')?'feed':route.startsWith('/movies/')?'movies':'web';
      return sendFile(req,res,join(base,root,route.split('/').at(-1)||'index.html'));
    }
    ensure(false,404,'Страница не найдена.');
  }catch(e){
    if(!e.status)console.error('Request failed',e.message);
    if(!res.destroyed&&!res.headersSent)reply({error:e.status?e.message:'Внутренняя ошибка. Попробуйте ещё раз.'},e.status||500);
  }
});
server.listen(Number(env.PORT||3000),env.HOST||'127.0.0.1',()=>console.log('CINATRA Studio',server.address()));
