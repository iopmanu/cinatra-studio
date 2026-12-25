import {createServer} from 'node:http';
import {finished} from 'node:stream/promises';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream, existsSync, readFileSync, mkdirSync, rmSync, statSync} from 'node:fs';
import {createUploads,sourceSignature} from './uploads.mjs';
import {createEncoder,createSearch} from './search.mjs';
import {createAnalysisQueue} from './analysis-queue.mjs';
import {randomUUID} from 'node:crypto';
import {session} from './session.mjs';
import {resolve,join,extname} from 'node:path';
import {createDiscovery} from './discovery.mjs';
import {createVisibility,allows,filmKey} from './visibility.mjs';
import {prepareDraft,compileLexicon} from './draft.mjs';
import {speechEnabled,transcribe} from './speech.mjs';
import {renderPromo} from './promo.mjs';
import {createMovieKeys} from './movie-keys.mjs';
import {createRanker} from './ranker.mjs';
import {createOrderPreview} from './learned.mjs';
import {createEngagement} from './engagement.mjs';
import {createDirectorySearch,directoryRevision,relatedKeys} from './public-search.mjs';
import {indexReleases,catalogInventory} from './official.mjs';
import {readManifest} from './manifest.mjs';
import {createCinema} from './cinema.mjs';
import {createFeedPages} from './pages.mjs';
import {eventTypes,activeSelections,MAX_MOVIE_SIGNALS,movieChannel,movieYears} from './catalog.mjs';

const env=process.env, base=import.meta.dirname;
const storage=resolve(env.STUDIO_DIR || join(base,'.data'));
const demo=resolve(env.STUDIO_DEMO || join(base,'demo'));
const rank=env.RANK_URL || 'http://127.0.0.1:8791';
const publicTitles=JSON.parse(readFileSync(join(base,'library/official/titles-ru.json'),'utf8'));
const identity=createMovieKeys(publicTitles);
const client=createRanker(rank,fetch,identity);
const library=resolve(env.STUDIO_SHOWCASE||join(base,'showcase'));
const manifest=join(library,'manifest.json');
const samples=readManifest(existsSync(manifest)?JSON.parse(readFileSync(manifest,'utf8')):[]);
const day=86400000, maxBytes=80*1024*1024;
mkdirSync(storage,{recursive:true,mode:0o700});
const db=new DatabaseSync(join(storage,'studio.sqlite'));
db.exec(
 'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=4000;'+
 'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);'+
 'CREATE TABLE IF NOT EXISTS events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT);'+
 'CREATE INDEX IF NOT EXISTS own_events ON events(owner,at DESC);'+
 'CREATE TABLE IF NOT EXISTS opinions(owner TEXT, movie TEXT, weight INTEGER, at INTEGER, PRIMARY KEY(owner,movie));'+
 'CREATE TABLE IF NOT EXISTS feedback(at INTEGER,difficulty TEXT,comment TEXT,selected INTEGER);'
);
const query=sql=>db.prepare(sql);
const previewOrder=env.CINATRA_ORDER_PREVIEW==='1'?createOrderPreview(db,client):null;
const cleanText=(s,n=180)=>String(s??'').replace(/[\x00-\x1f]/g,' ').trim().slice(0,n);
const analyses=new Map();
function folder(id){return id==='demo'?demo:join(samples.has(id)?library:storage,id)}
for(const [id,meta] of samples){
  const dir=folder(id);
  const a=load(id);
  if(!a.clips.length||!a.clips.every(c=>/^c\d+$/.test(c.id)&&['.jpg','.mp4'].every(ext=>existsSync(join(dir,c.id+ext)))))
    throw new Error('Missing clips for '+id);
  Object.assign(meta,{duration:a.duration,count:a.clips.length});
  if(Number.isFinite(a.sourceStartSec))meta.sourceStartSec=a.sourceStartSec;
}
function load(id) {
  if (!analyses.has(id)) {
    // Index ordinals are bound to the original demo object, never a job name.
    // Keep the immutable public set resident. Only dynamic analyses use FIFO.
    if (analyses.size>=192) {
      for(const key of analyses.keys())if(key!=='demo'&&!samples.has(key)){analyses.delete(key);break}
    }
    analyses.set(id,JSON.parse(readFileSync(join(folder(id),'analysis.json'),'utf8')));
  }
  return analyses.get(id);
}
let demoRecord;
function demoMeta(){
  if(!existsSync(join(demo,'analysis.json'))) return null;
  if(demoRecord)return demoRecord;
  const m=load('demo');
  return demoRecord={id:'demo',title:env.DEMO_TITLE || 'Земля с орбиты',description:'Демонстрационный материал',demo:true,
    credit:'Съёмка с МКС · Earth Science and Remote Sensing Unit, NASA Johnson Space Center',url:'https://eol.jsc.nasa.gov/',
    status:'ready',progress:100,count:m.clips.length,duration:m.duration};
}
function examples(){
  const first=demoMeta();
  return new Map(first?[[first.id,first],...samples]:samples);
}
if(env.STUDIO_SCENE_SHARD==='1'){
  client.mountLibrary([...examples().values()].filter(j=>!j.studioOnly),load);
}
const initial=await client.health();
const visibility=createVisibility(db,examples,{
  delayMs:Number(env.PUBLICATION_DELAY_MS||60000),publicTitles,identity,
  ratings:{
    rejected:owner=>manual(owner).filter(v=>v.weight===-1).map(v=>v.id),
    removeRejection:removeOpinion
  }
});
const {getJob,listJobs,viewerJob}=visibility;
const views=createEngagement(db,{viewerJob,load});
const revision=directoryRevision(join(base,'library'));
const related=relatedKeys({library:join(base,'library'),folder:env.CINATRA_DOCUMENT_SHARD,
  documents:initial.documents,revision});
const releases=indexReleases(JSON.parse(readFileSync(join(base,'library/official-scenes.json'),'utf8')),
  JSON.parse(readFileSync(join(base,'library/official/descriptions.json'),'utf8')),client.descriptions,
  JSON.parse(readFileSync(join(base,'library/official/labels-ru.json'),'utf8')),identity.id,related,
  JSON.parse(readFileSync(join(base,'library/official/publisher-names.json'),'utf8')));
const discovery=createDiscovery({client,visibility,history,manual,load,engagement:views.history,shown:views.shown});
const inventory=catalogInventory(releases,client);
const queryDir=env.CINATRA_QUERY_MODEL;
const hasEncoder=queryDir&&['tokenizer.json','onnx/model_quint8_avx2.onnx','2_Dense/model.safetensors']
  .every(name=>existsSync(join(queryDir,name)));
const encoder=createEncoder({folder:hasEncoder?queryDir:null,python:env.PYTHON||'python3'});
const search=createSearch({client,encoder,visibility,load,shown:views.shown});
const textEncoder=createEncoder({folder:hasEncoder&&env.CINATRA_TEXT_MODEL?env.CINATRA_DOCUMENT_SHARD:null,
  directoryRevision:revision,python:env.PYTHON||'python3'});
const directory=createDirectorySearch({client,releases,inventory,titles:publicTitles,visibility,encoder:textEncoder,revision});
let publishedSearch=directory.enabled(initial.documents);
const cinema=createCinema(db,{releases,inventory,canSearch:()=>publishedSearch,titles:publicTitles,visibility,discovery,client,manual,keyFor:identity.id});
function purge(id) {
  analyses.delete(id);
  visibility.drop(id);
  views.drop(id);
  query('DELETE FROM events WHERE jobId=?').run(id);
  query('DELETE FROM jobs WHERE id=?').run(id);
  rmSync(folder(id),{recursive:true,force:true});
}
function expire(){
  visibility.expire();
  views.expire();
  cinema.expire();
  const now=Date.now();
  for(const {id} of query('SELECT id FROM jobs WHERE at<?').all(now-day))purge(id);
  query('DELETE FROM events WHERE at<?').run(now-7*day);
  query('DELETE FROM opinions WHERE at<?').run(now-7*day);
  query('DELETE FROM feedback WHERE at<?').run(now-30*day);
}
expire();
setInterval(expire,600000).unref();
const jobs=createAnalysisQueue(db,storage,env.PYTHON||'python3');
let receiving=0;
function ensure(ok,status,message){
  if(!ok)throw Object.assign(new Error(message),{status});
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
function checkCapacity(owner){
  ensure(jobs.pending<4,429,'Сервис занят. Повторите позже.');
  ensure(query('SELECT COUNT(*) AS n FROM jobs WHERE owner=?').get(owner).n<12,429,'Сначала удалите старые загрузки.');
  ensure(query('SELECT COUNT(*) AS n FROM jobs').get().n<60,429,'Хранилище заполнено.');
}
async function metadata({name,title,description,sourceId}){
  ensure(typeof name==='string'&&name.length<=512&&/\.(mp4|webm|mov)$/i.test(name),400,'Нужен файл MP4, WebM или MOV.');
  ensure([title,description,sourceId].every(s=>s==null||typeof s==='string'),400,'Проверьте данные видео.');
  sourceId=cleanText(sourceId,32);
  ensure(!sourceId||/^\d{1,10}$/.test(sourceId),400,'Нужен числовой MovieLens ID.');
  sourceId=identity.id(sourceId);
  const source=sourceId?await client.source(sourceId):null;
  ensure(!sourceId||source,400,'Фильм не найден в каталоге. Проверьте привязку.');
  return {id:randomUUID(),title:cleanText(title,100)||cleanText(name,100),
    description:cleanText(description,600),demo:false,sourceId,source,status:'pending',progress:0};
}
const uploads=createUploads({storage,metadata,accept:jobs.accept,readBody,checkCapacity,
  hasJob:(owner,id)=>!!query('SELECT 1 FROM jobs WHERE owner=? AND id=?').get(owner,id)});
setInterval(uploads.expire,60000).unref();

async function upload(req,owner){
  ensure(receiving<2,429,'Сервис занят. Повторите позже.');
  checkCapacity(owner);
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
    const meta=await metadata({name:f.name,title:form.get('title'),description:form.get('description'),
      sourceId:form.get('sourceId')});
    const bytes=new Uint8Array(await f.arrayBuffer());
    meta.sourceCheck=sourceSignature(bytes);
    await jobs.submit(owner,meta,bytes,checkCapacity);
    return {id:meta.id};
  }finally{receiving--}
}
function history(owner){
  return query('SELECT at,jobId,clipId,type FROM events WHERE owner=? AND at>? ORDER BY at DESC, rowid DESC LIMIT 80')
    .all(owner,Date.now()-7*day);
}
function manual(owner){
  return identity.recent(query('SELECT movie AS id,weight FROM opinions WHERE owner=? AND at>? ORDER BY at DESC,rowid DESC LIMIT ?')
    .all(owner,Date.now()-7*day,MAX_MOVIE_SIGNALS));
}
function removeOpinion(owner,id) {
  const remove=query('DELETE FROM opinions WHERE owner=? AND movie=?');
  for(const key of identity.members(id))remove.run(owner,key);
}
function writeOpinions(owner,votes) {
  // New rowids preserve selection order even when an expired rating returns.
  const upsert=query('INSERT OR REPLACE INTO opinions VALUES(?,?,?,?)');
  const limit=query('DELETE FROM opinions WHERE rowid IN (SELECT rowid FROM opinions WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET ?)');
  const now=Date.now();
  db.exec('BEGIN IMMEDIATE');
  try{
    for(const {id,weight} of votes){
      if(identity.members(id).length>1)removeOpinion(owner,id);
      upsert.run(owner,identity.id(id),weight,now);
    }
    limit.run(owner,MAX_MOVIE_SIGNALS);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error}
}
async function favorites(owner,ids,preview=false) {
  ensure(Array.isArray(ids)&&ids.length>=1&&ids.length<=3&&new Set(ids).size===ids.length
    &&ids.every(id=>typeof id==='string'&&/^[1-9]\d{0,9}$/.test(id)),400,'Выберите от одного до трёх разных фильмов.');
  ids=ids.map(identity.id);
  ensure(new Set(ids).size===ids.length,400,'Выберите разные фильмы.');
  ensure((await client.lookupMovies(ids)).length===ids.length,404,'Фильм недоступен.');
  // Recheck after the asynchronous lookup. A stale picker or a retry must
  // never override a later negative vote, a hide, or the age of an existing like.
  const current=new Map(manual(owner).map(v=>[v.id,v.weight]));
  const hidden=new Set(visibility.hidden(owner).map(row=>row.filmKey));
  ensure(ids.every(id=>!hidden.has('movie:'+id)&&current.get(id)!==-1),409,'Список изменился. Выберите фильмы заново.');
  const votes=ids.filter(id=>!current.has(id)).map(id=>({id,weight:1}));
  if(preview){
    ensure(votes.length===ids.length,409,'Оценки изменились. Выберите фильмы заново.');
    return discovery.preview(owner,votes);
  }
  if(votes.length)writeOpinions(owner,votes);
  return {added:votes.length};
}
const feedPages=createFeedPages();
function feed(owner,params,job=null){
  const collection=params.get('collection');
  ensure(collection===null||(!job&&collection==='modern'&&params.getAll('collection').length===1),400,'Неизвестная подборка.');
  const wholeFilm=job?.demo===true&&params.get('film')==='1';
  const taste=params.get('taste');
  ensure(taste===null||(!job&&taste==='genres'&&params.has('limit')&&params.getAll('taste').length===1),400,'Неизвестный режим ленты.');
  return feedPages(owner,wholeFilm?null:job?.id??null,params,async page=>{
    if(taste)page={...page,favoriteGenres:true};
    try{return await discovery.feed(owner,job,page,collection,wholeFilm)}
    catch(error){
      // A second tab can hide or display a card while the ranker is working.
      // Retry from a new visibility snapshot without advancing the cursor.
      if(error.status!==409)throw error;
      return discovery.feed(owner,job,page,collection,wholeFilm);
    }
  },wholeFilm?'film:'+job.id:taste?[collection,taste]:collection);
}
// Keep artwork out of ranking, evaluation and profile storage. Supply only
// the opaque keys needed on this page, never arbitrary third-party URLs.
const artKeys = JSON.parse(readFileSync(new URL('./library/official/backdrops.json',import.meta.url)));
const recentFilms = JSON.parse(readFileSync(new URL('./library/official/releases.json',import.meta.url)));
function illustrate(item) {
  const release=recentFilms[item.id];
  if (release) {
    const {backdrop,tmdbId,votes,date}=release;
    return {...item,backdrop,release:{tmdbId,votes,date}};
  }
  return Object.hasOwn(artKeys,item.id)?{...item,backdrop:artKeys[item.id]}:item;
}
function illustrated(page) {
  return {...page,items:page.items.map(illustrate),...(page.profile?{profile:page.profile.map(illustrate)}:{})};
}
async function discover(owner,params){
  const genre=cleanText(params.get('genre'),40),search=cleanText(params.get('q'),100);
  const mode=params.get('mode')??'personal',limit=Number(params.get('limit')??24),offset=Number(params.get('offset')??0);
  ensure(['personal','popular'].includes(mode)&&Number.isInteger(limit)&&limit>=1&&limit<=60
    &&Number.isInteger(offset)&&offset>=0&&offset<=100000,400,'Проверьте режим и размер страницы.');
  const official=params.get('official')==='1';
  const cardsOnly=params.get('view')==='cards';
  ensure(!params.has('view')||(cardsOnly&&params.getAll('view').length===1),400,'Неизвестный вид каталога.');
  const installed=await inventory();
  const page=await discovery.catalog(owner,{query:official?identity.id(search):search,genre,mode,limit,offset,cardsOnly,channel:movieChannel(params),...movieYears(params),
    directory:official?installed.eligible(visibility.hidden(owner)):undefined,
    onlyClips:!official&&params.get('onlyClips')==='1'});
  return illustrated(installed.annotate(page));
}
// These public design assets are shared across views. Serve them before
// session creation. Documents, API data and all user media stay no-store.
const designAssets=new Map([
  ['/onest.woff2','web/onest.woff2'],['/mark.svg','web/mark.svg'],
  ['/tmdb.svg','web/tmdb.svg'],['/movies/posters.svg','movies/posters.svg']
]);
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.jpg':'image/jpeg',
  '.srt':'application/x-subrip; charset=utf-8','.vtt':'text/vtt; charset=utf-8','.csv':'text/csv; charset=utf-8','.mp4':'video/mp4','.gif':'image/gif','.zip':'application/zip','.svg':'image/svg+xml','.woff2':'font/woff2','.webp':'image/webp'};
function sendFile(req,res,path,staticAsset=false){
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
  if(staticAsset)headers['cache-control']='private, max-age=86400';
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
    // The feed is the entry point for both publisher links and local clips.
    // Keep old player deep links, including movie, episode and taste filters.
    const overview=(route==='/feed/'||route==='/feed/index.html') &&
      !['job','collection','taste','play'].some(key=>url.searchParams.has(key));
    const artwork=overview||route==='/feed/cinema.html'||route.startsWith('/movies/');
    const images=artwork?' https://i.ytimg.com https://image.tmdb.org':route==='/find.html'?' https://image.tmdb.org':'';
    res.setHeader('content-security-policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:"+images+"; media-src 'self' blob:; object-src 'none'; base-uri 'none'");
    const method=req.method, read=method==='GET'||method==='HEAD';
    if(!read)ensure(req.headers['sec-fetch-site']!=='cross-site',403,'Недопустимый источник.');
    if(read && route==='/api/live')return reply({status:'ok'});
    if(read && route==='/api/health'){
      const {ready,orderPreview,search:find,documents}=await client.health();
      publishedSearch=directory.enabled(documents);
      return reply({status:ready?'ok':'degraded',ranker:ready,speech:speechEnabled,demo:!!demoMeta(),
        directorySearch:publishedSearch,relatedScenes:publishedSearch&&related.size===documents.references?related.size:0,
        directoryWorker:textEncoder.status(),
        sceneSearch:!!find&&encoder.configured,similarScenes:!!find,searchWorker:encoder.status(),
        orderPreview:!!previewOrder&&orderPreview===true,transport:client.state()},ready?200:503);
    }
    if(read&&designAssets.has(route))return sendFile(req,res,join(base,designAssets.get(route)),true);
    const owner=session(req,res);
    if(route==='/api/search/titles'&&method==='POST'){
      const body=await json(req,1024);
      ensure(typeof body?.query==='string'&&body.query.length<=100&&Object.keys(body).length===1,
        400,'Укажите название фильма до 100 символов.');
      const filters=new URLSearchParams({q:body.query,limit:4,view:'cards'});
      const {items,total}=await discover(owner,filters);
      return reply({total,items:items.map(({id,title,ruTitle,year,backdrop,officialCount,genres})=>
        ({id,title,ruTitle,year,backdrop,officialCount,genres}))});
    }
    if(route==='/api/search/directory'&&method==='POST')return reply(await directory.find(owner,await json(req,2048)));
    if(route==='/api/search'&&method==='POST')return reply(await search.find(owner,await json(req,2048)));
    if(route==='/api/movies'&&read)return reply(await discover(owner,url.searchParams));
    if(route==='/api/movies/order'&&read&&previewOrder)return reply(await previewOrder(owner,url.searchParams));
    const alternatives=/^\/api\/movies\/([1-9]\d{0,9})\/alternatives$/.exec(route);
    if(alternatives&&read)return reply(await cinema.alternatives(owner,alternatives[1]));
    const titleClips=/^\/api\/movies\/([1-9]\d{0,9})\/clips$/.exec(route);
    if(titleClips&&read){
      const movieId=titleClips[1];
      const mode=url.searchParams.get('mode')??'personal';
      ensure(['personal','popular'].includes(mode),400,'Проверьте режим.');
      const links=await releases.order([movieId],mode==='personal'?manual(owner):[]);
      return reply({...await discovery.gallery(owner,identity.id(movieId),mode==='personal'),movieId,official:links.get(movieId)});
    }
    if(route==='/api/movies/saved' && read){
      const ids=(url.searchParams.get('ids')||'').split(',');
      ensure(ids.length<=100 && new Set(ids).size===ids.length && ids.every(id=>/^[1-9]\d{0,9}$/.test(id)),
        400,'Укажите от одного до ста разных фильмов.');
      const items=await client.lookupMovies(ids);
      // A direct link created on a larger installation can still identify a
      // published scene. Keep it separate from normal lookups and saved lists.
      if(!items.length&&ids.length===1&&url.searchParams.get('published')==='1'){
        const id=identity.id(ids[0]);
        if(publicTitles[id]&&releases.get(id).length&&!visibility.excludedIds(owner).includes(id))
          return reply({items:[{id:ids[0],title:publicTitles[id],genres:[],onlyPublisher:true}]});
      }
      return reply(illustrated({items}));
    }
    if(route==='/api/movies/similar' && read){
      const id=url.searchParams.get('id');
      ensure(id&&/^[1-9]\d{0,9}$/.test(id),400,'Укажите фильм из каталога.');
      ensure(await client.source(id),404,'Фильм не найден в каталоге.');
      const blockedIds=visibility.excludedIds(owner);
      const {items}=await client.movies({similarTo:id,limit:10,...(blockedIds.length?{blockedIds}:{})});
      const current=new Set(visibility.excludedIds(owner));
      ensure(items.every(m=>!current.has(identity.id(m.id))),409,'Список изменился. Откройте фильм заново.');
      return reply(illustrated({items}));
    }
    if(route==='/api/movies/signals'&&method==='POST'){
      const {id,weight}=await json(req);
      ensure(typeof id==='string'&&/^[1-9]\d{0,9}$/.test(id)&&[-1,0,1].includes(weight),400,'Проверьте фильм и оценку.');
      if(weight===0)removeOpinion(owner,id);
      else{
        ensure(await client.source(id),404,'Нет такого фильма.');
        writeOpinions(owner,[{id,weight}]);
      }
      return reply({ok:true});
    }
    if(route==='/api/movies/signals'&&method==='DELETE'){
      db.exec('BEGIN');
      try{
        query('DELETE FROM opinions WHERE owner=?').run(owner);
        visibility.reset(owner);
        views.reset(owner);
        cinema.reset(owner);
        query('DELETE FROM events WHERE owner=?').run(owner);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
      return reply({ok:true});
    }
    if(route==='/api/jobs' && read)return reply({jobs:listJobs(owner)});
    if(route==='/api/feed/favorites'&&read){
      const offset=Number(url.searchParams.get('offset')??0);
      ensure(Number.isSafeInteger(offset)&&offset>=0&&offset<=100000,400,'Неверная страница выбора.');
      return reply(await discovery.choices(owner,cleanText(url.searchParams.get('q'),100),offset,6));
    }
    if(method==='POST'&&(route==='/api/feed/favorites'||route==='/api/feed/favorites/preview')){
      return reply(await favorites(owner,(await json(req,512))?.ids,route.endsWith('/preview')));
    }
    if(route==='/api/feed/cinema'&&read){
      const loadPage=async()=>{
        const page=await cinema.page(owner,url.searchParams,method==='GET');
        return url.searchParams.get('surface')==='feed'?page:illustrated(page);
      };
      try{return reply(await loadPage())}
      catch(error){if(error.status!==409)throw error;return reply(await loadPage())}
    }
    if(route==='/api/feed/cinema/activity'&&read)return reply(cinema.summary(owner));
    if(route==='/api/feed/cinema/activity'&&method==='POST'){
      cinema.record(owner,await json(req,512));
      return reply({ok:true});
    }
    if(route==='/api/feed/cinema/visible'&&method==='POST'){
      const {display}=await json(req,512);
      cinema.visible(owner,display);
      return reply({ok:true});
    }
    if(route==='/api/feed/cinema/shown'&&method==='POST'){
      const {display}=await json(req,512);
      cinema.show(owner,display);
      return reply({ok:true});
    }
    if(route==='/api/feed/cinema/hide'&&method==='POST'){
      const {id,requestId}=await json(req,512);
      visibility.hideTitle(owner,identity.id(id),requestId);
      return reply({ok:true});
    }
    if(route==='/api/feed'&&read){
      const result=await feed(owner,url.searchParams);
      if(result.page&&method==='GET')views.issue(owner,result.clips);
      return reply(result);
    }
    if(route==='/api/feed/shown'&&method==='POST'){
      const {display}=await json(req,512);
      views.show(owner,display);
      return reply({ok:true});
    }
    if(route==='/api/feed/engagement'&&read)return reply(views.summary(owner));
    if(route==='/api/feed/engagement'&&method==='POST'){
      views.report(owner,await json(req,1024));
      return reply({ok:true});
    }
    if(route==='/api/feed/restore'&&method==='POST'){
      const {filmKey:raw,showCard,displays,previousDisplay,surface,clearRating}=await json(req);
      const key=identity.film(raw);
      let display,replacements=[];
      db.exec('BEGIN IMMEDIATE');
      try{
        if(visibility.reopen(owner,key,clearRating)){
          replacements=views.restore(owner,key,displays);
          display=cinema.restore(owner,key,showCard===true,previousDisplay,surface);
        }
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
      // An external-only title has no local clip to search for on later pages.
      const local=visibility.library(owner,true).some(job=>filmKey(job)===key);
      return reply({ok:true,display,replacements,local});
    }
    const publication=/^\/api\/jobs\/([a-z0-9-]+)\/publication$/.exec(route);
    if(publication&&['POST','DELETE'].includes(method)){
      const body=method==='POST'?await json(req):null;
      const result=visibility.changePublication(owner,publication[1],body,load);
      if(method==='DELETE')views.drop(publication[1]);
      return reply(result);
    }
    if(route==='/api/uploads'&&method==='POST')return reply(await uploads.begin(owner,await json(req)),201);
    const transfer=/^\/api\/uploads\/([a-f0-9-]{36})$/.exec(route);
    if(transfer&&method==='PUT')return reply(await uploads.put(owner,transfer[1],req));
    if(transfer&&method==='DELETE')return reply(uploads.cancel(owner,transfer[1]));
    if(route==='/api/jobs' && method==='POST'){
      if(req.headers['content-type']?.startsWith('application/json')){
        const {uploadId}=await json(req,512);
        return reply(uploads.finish(owner,uploadId),202);
      }
      return reply(await upload(req,owner),202);
    }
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
        const {payload,describe}=prepareDraft(job,load(id).clips,data,compileLexicon(await client.lexicon()));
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
      const result=await (scoped?feed(owner,url.searchParams,job):discovery.editor(owner,job));
      if(result.page&&method==='GET')views.issue(owner,result.clips,false);
      return reply(result);
    }
    if(route==='/api/events'&&method==='DELETE'){
      db.exec('BEGIN');
      try{
        visibility.reset(owner);
        views.reset(owner);
        cinema.reset(owner);
        query('DELETE FROM events WHERE owner=?').run(owner);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
      return reply({ok:true});
    }
    if((route==='/api/events'||route==='/api/feedback') && method==='POST'){
      const b=await json(req);
      const job=typeof b.jobId==='string' && (route==='/api/events'?viewerJob:getJob)(owner,b.jobId);
      ensure(job?.status==='ready',404,'Нет такой загрузки.');
      if(route==='/api/events'){
        ensure(!job.shared||allows(job,b.clipId),404,'Нет доступа к клипу.');
        ensure(eventTypes.has(b.type)&&load(job.id).clips.some(c=>c.id===b.clipId),400,'Неизвестное событие или сцена.');
        if(visibility.record(owner,job,b.clipId,b.type,b.requestId))views.action(owner,b);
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
      return sendFile(req,res,join(base,root,overview?'cinema.html':route.split('/').at(-1)||'index.html'));
    }
    ensure(false,404,'Страница не найдена.');
  }catch(e){
    if(!e.status)console.error('Request failed',e.message);
    if(!res.destroyed&&!res.headersSent&&e.retryAfter)res.setHeader('retry-after',String(e.retryAfter));
    if(!res.destroyed&&!res.headersSent)reply({error:e.status?e.message:'Внутренняя ошибка. Попробуйте ещё раз.'},e.status||500);
  }
});
server.listen(Number(env.PORT||3000),env.HOST||'127.0.0.1',()=>{
  console.log('CINATRA Studio',server.address());
  // Optional startup pass in each worker. No sessions, HTTP requests, profile
  // changes or readiness dependency on the private text models.
  if(env.CINATRA_WARM_SEARCH==='1'){
    for(const worker of [encoder,textEncoder]){
      if(worker.configured)worker.encode('прогрев').catch(()=>{});
    }
  }
});

function shutdown(){
  server.close();
  encoder.stop();
  textEncoder.stop();
  jobs.stop();
}
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
