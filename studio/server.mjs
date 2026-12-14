import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream, existsSync, readFileSync, mkdirSync, rmSync, statSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {randomBytes, randomUUID,createHash} from 'node:crypto';
import {resolve,join,extname} from 'node:path';
import {candidatesFor, requestRanking, weights} from './personalize.mjs';
import {lookupSource} from './source.mjs';

const env=process.env, base=import.meta.dirname;
const storage=resolve(env.STUDIO_DIR || join(base,'.data'));
const demo=resolve(env.STUDIO_DEMO || join(base,'demo'));
const rank=env.RANK_URL || 'http://127.0.0.1:8791';
const day=86400000, maxBytes=80*1024*1024;
mkdirSync(storage,{recursive:true,mode:0o700});
const db=new DatabaseSync(join(storage,'studio.sqlite'));
db.exec(
 'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;'+
 'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);'+
 'CREATE TABLE IF NOT EXISTS events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT);'+
 'CREATE INDEX IF NOT EXISTS own_events ON events(owner,at DESC);'+
 'CREATE TABLE IF NOT EXISTS feedback(at INTEGER,difficulty TEXT,comment TEXT,selected INTEGER);'
);
const query=sql=>db.prepare(sql);
const save=(id,meta)=>query('UPDATE jobs SET meta=? WHERE id=?').run(JSON.stringify(meta),id);
const cleanText=(s,n=180)=>String(s??'').replace(/[\x00-\x1f]/g,' ').trim().slice(0,n);
const analyses=new Map();
function folder(id){return id==='demo'?demo:join(storage,id)}
function load(id) {
  if (!analyses.has(id)) {
    if (analyses.size>=24) analyses.delete(analyses.keys().next().value);
    analyses.set(id,JSON.parse(readFileSync(join(folder(id),'analysis.json'),'utf8')));
  }
  return analyses.get(id);
}
function demoMeta(){
  if(!existsSync(join(demo,'analysis.json'))) return null;
  const m=load('demo');
  return {id:'demo',title:env.DEMO_TITLE || 'Земля с орбиты',description:'Демонстрационный материал',demo:true,
    status:'ready',progress:100,count:m.clips.length,duration:m.duration};
}
function getJob(owner,id) {
  if(id==='demo')return demoMeta();
  const r=query('SELECT meta FROM jobs WHERE owner=? AND id=?').get(owner,id);
  return r?JSON.parse(r.meta):null;
}
function purge(id) {
  analyses.delete(id);
  query('DELETE FROM events WHERE jobId=?').run(id);
  query('DELETE FROM jobs WHERE id=?').run(id);
  rmSync(folder(id),{recursive:true,force:true});
}
function expire(){
  const now=Date.now();
  for(const {id} of query('SELECT id FROM jobs WHERE at<?').all(now-day))purge(id);
  query('DELETE FROM events WHERE at<?').run(now-7*day);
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
async function json(req){
  ensure(req.headers['content-type']?.startsWith('application/json'),415,'Нужен JSON.');
  const data=await readBody(req,8192);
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
    const source=sourceId?lookupSource(sourceId):null;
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
  const rows=query('SELECT * FROM events WHERE owner=? ORDER BY at DESC LIMIT 80').all(owner);
  const recent=[], known=new Set();
  for(const row of rows){
    // Repeated clicks and toggles count once per type, the most recent selection wins.
    const k=row.jobId+'/'+row.clipId+'/'+(row.type==='deselect'?'select':row.type);
    if(known.has(k))continue;
    known.add(k);
    const job=getJob(owner,row.jobId);
    if(job?.status!=='ready')continue;
    const clip=load(job.id).clips.find(c=>c.id===row.clipId);
    if(clip)recent.push({...row,clip,source:job.source});
  }
  return recent;
}
function listJobs(owner){
  const rows=query('SELECT meta FROM jobs WHERE owner=? ORDER BY at DESC').all(owner);
  return [...rows.map(r=>JSON.parse(r.meta)),demoMeta()].filter(Boolean);
}
async function getClips(jobs,owner,mode){
  const recent=mode==='feed'?history(owner):[];
  const input=[], mapping=new Map(),models=new Set();
  for (const job of jobs) {
    const a=load(job.id);
    models.add(a.engine);
    const candidates=candidatesFor(job,a.clips,recent);
    for(const [idx,features] of candidates.entries()){
      // Overlap checks apply within a single timeline. Two uploads can share a movieId.
      const key=job.id+':'+features.id;
      mapping.set(key,{job,features,clip:a.clips[idx]});
      input.push({...features,id:key,sourceId:job.id});
    }
  }
  if (!input.length) return {model:'',engine:'',clips:[],historyCount:recent.length};
  let result;
  try{result=await requestRanking(rank,input,mode)}
  catch(e){console.warn(e.message);ensure(false,503,'Сервис рекомендаций временно недоступен. Повторите запрос.')}
  const clips=result.items.map(({id,score,reason})=>{
    const {job,features,clip:c}=mapping.get(id);
    const src='/media/'+job.id+'/'+c.id;
    const selected=recent.some(e=>e.jobId===job.id && e.clipId===c.id && e.type==='select');
    return {...features,selected,jobId:job.id,jobTitle:job.title,title:c.title,reason:c.reason,features:c.features,score,rankReason:reason,
      src:src+'.mp4',poster:src+'.jpg'};
  });
  return {model:[...models].join(', '),engine:result.engine,historyCount:recent.length,clips};
}
const mime={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.jpg':'image/jpeg',
  '.mp4':'video/mp4','.gif':'image/gif','.zip':'application/zip','.svg':'image/svg+xml','.woff2':'font/woff2','.webp':'image/webp'};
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
      return reply({status:ready?'ok':'degraded',ranker:ready,demo:!!demoMeta()},ready?200:503);
    }
    if(route==='/api/jobs' && read)return reply({jobs:listJobs(owner)});
    if(route==='/api/feed' && read) return reply(await getClips(listJobs(owner).filter(j=>j.status==='ready'),owner,'feed'));
    if(route==='/api/jobs' && method==='POST')return reply(await upload(req,owner),202);
    const jobUrl=/^\/api\/jobs\/([a-z0-9-]+)(\/clips)?$/.exec(route);
    if(jobUrl){
      const job=getJob(owner,jobUrl[1]);
      ensure(job,404,'Нет такой загрузки.');
      if(read && !jobUrl[2])return reply(job);
      if(method==='DELETE' && !jobUrl[2]){
        ensure(!job.demo && ['ready','error'].includes(job.status),409,'Удаление недоступно.');
        purge(job.id);return reply({ok:true});
      }
      ensure(read&&job.status==='ready',409,'Подождите завершения анализа.');
      return reply(await getClips([job],owner,url.searchParams.get('mode')==='feed'?'feed':'editor'));
    }
    if(route==='/api/events'&&method==='DELETE'){
      query('DELETE FROM events WHERE owner=?').run(owner);return reply({ok:true});
    }
    if((route==='/api/events'||route==='/api/feedback') && method==='POST'){
      const b=await json(req);
      const job=typeof b.jobId==='string' && getJob(owner,b.jobId);
      ensure(job?.status==='ready',404,'Нет такой загрузки.');
      if(route==='/api/events'){
        ensure(Object.hasOwn(weights,b.type)&&typeof b.type==='string'&&load(job.id).clips.some(c=>c.id===b.clipId),400,'Неизвестное событие или сцена.');
        query('INSERT INTO events VALUES(?,?,?,?,?)').run(owner,Date.now(),job.id,b.clipId,b.type);
      }else{
        ensure(['easy','medium','hard'].includes(b.difficulty),400,'Укажите сложность.');
        const n=history(owner).filter(x=>x.jobId===job.id&&x.type==='select').length;
        query('INSERT INTO feedback VALUES(?,?,?,?)').run(Date.now(),b.difficulty,cleanText(b.comment,800),n);
      }
      return reply({ok:true});
    }
    const media=/^\/media\/([a-z0-9-]+)\/(c\d+\.(?:jpg|mp4))$/.exec(route);
    if(read && media){
      ensure(getJob(owner,media[1])?.status==='ready',404,'Нет доступа к клипу.');
      return sendFile(req,res,join(folder(media[1]),media[2]));
    }
    if (read && route==='/feed'){res.writeHead(302,{location:'/feed/'+url.search});return res.end();}
    if (read && env.COURSE_DIR && route==='/course/'){res.writeHead(302,{location:'/course'});return res.end();}
    if(read && env.COURSE_DIR && route==='/demo.html')res.setHeader('content-security-policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:");
    if(read && env.COURSE_DIR && ['/demo.html','/demo.gif','/CINATRA.zip','/course/','/course','/demo.mp4','/semester.zip','/defense.mp4','/studio.zip'].includes(route)){
      return sendFile(req,res,join(env.COURSE_DIR,route.startsWith('/course')?'index.html':route.slice(1)));
    }
    if(read && /^\/(?:feed\/)?(?:[\w-]+\.(?:js|css|html|svg|webp|woff2))?$/.test(route)){
      const feed=route.startsWith('/feed/');
      return sendFile(req,res,join(base,feed?'feed':'web',route.split('/').at(-1)||'index.html'));
    }
    ensure(false,404,'Страница не найдена.');
  }catch(e){
    if(!e.status)console.error('Request failed',e.message);
    if(!res.headersSent)reply({error:e.status?e.message:'Внутренняя ошибка. Попробуйте ещё раз.'},e.status||500);
  }
});
server.listen(Number(env.PORT||3000),env.HOST||'127.0.0.1',()=>console.log('CINATRA Studio',server.address()));
