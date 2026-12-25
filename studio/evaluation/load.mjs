// Run against a dedicated loopback instance. Never import real accounts or use the live port.
// See evaluation/LOAD.md for data, units, warm-up, corpus and percentile definitions.
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Agent,request} from 'node:http';
import {performance} from 'node:perf_hooks';
import {readManifest} from '../manifest.mjs';
import {createRanker} from '../ranker.mjs';
import {createDiscovery} from '../discovery.mjs';

const {values:v} = parseArgs({options:Object.fromEntries([
  'port','java','library','demo','clients','cases','requests','warmup','jpid','npid','rate','variant','shard','votes'
].map(k=>[k,{type:'string'}]))});
function integer(value, lo, hi) {
  const n=Number(value);
  assert(Number.isSafeInteger(n) && n>=lo && n<=hi,String(value));
  return n;
}
const web=integer(v.port,1024,65535), java=integer(v.java,1024,65535);
assert(web!==3000 && java!==3000 && web!==java && v.library && v.demo,'Use an isolated installation');
const sizes=(v.clients||'1,4,10,24').split(',').map(x=>integer(x,1,64));
const scenarios=(v.cases||'rank,discover,feed,movies,mixed').split(',');
const n=integer(v.requests||240,1,100000),warm=integer(v.warmup||24,0,5000);
const agent=new Agent({keepAlive:true,maxSockets:72,maxFreeSockets:64});
const ids=['2571','260','318','1','589','34','480','593','1196','527','588','47','1198','50','293','296','912','457','364','1258','356','592','1214','32'];
const len=integer(v.votes||3,0,ids.length);
const sequence=len===3?[0,1,4]:Array.from({length:len},(_,k)=>k);
const votes=i=>sequence.map(k=>({id:ids[(i+k)%ids.length],weight:k%5===4?-1:1}));
const raw=(...path)=>JSON.parse(readFileSync(join(...path),'utf8'));
const jobs=[{id:'demo',title:'Demo',status:'ready',demo:true},...[...readManifest(raw(v.library,'manifest.json')).values()].filter(j=>!j.studioOnly)];
const analyses=new Map(jobs.map(j=>[j.id,raw(j.id==='demo'?v.demo:join(v.library,j.id),'analysis.json')]));
const count=[...analyses.values()].reduce((sum,m)=>sum+m.clips.length,0);
assert(count>48);
const host='127.0.0.1', origin='http://'+host+':'+java;
const prepared=[];
let capture;
const client=createRanker(origin,(url,init)=>{
  if(capture && ['/v2/discovery','/v2/clips'].includes(new URL(url).pathname))
    capture[new URL(url).pathname]=Buffer.from(init.body);
  return fetch(url,init);
});
const model=createDiscovery({client,manual:votes,history:()=>[],load:id=>analyses.get(id),visibility:{
  hidden:()=>[],library:()=>jobs,current:()=>true
}});
async function fixtures() {
  if(v.shard==='1'){
    client.mountLibrary(jobs,id=>analyses.get(id));
    await client.health();
    assert.equal(client.state().indexedScenes,count,'Check the public library revision');
    const status=await fetch('http://'+host+':'+web+'/api/health').then(r=>r.json());
    assert.equal(status.transport.indexedScenes,count,'Studio is not using the same shard');
  }
  for(let i=0;i<6;i++){
    capture={};
    const result=await model.feed(i,null,{limit:12,excludedIds:[]});
    assert.equal(result.page.total,count);
    prepared.push(capture);
  }
  capture=null;
}
const routes={
  rank:'/v2/clips',discover:'/v2/discovery',feed:'/api/feed?limit=12',
  movies:'/api/movies?limit=24',official:'/api/movies?official=1&limit=24',
  gallery:'/api/movies/80834/clips',editor:'/api/jobs/sintel/clips',
  second:'/api/movies?limit=24&offset=24',secondCards:'/api/movies?limit=24&offset=24&view=cards',
  hints:'/api/movies?q=the&limit=6',hintsCards:'/api/movies?q=the&limit=6&view=cards',
  compare:'/api/movies?limit=10',compareCards:'/api/movies?limit=10&view=cards',
  cinema:'/api/feed/cinema?limit=9',premieres:'/api/feed/cinema?limit=9&since=2024',
  titles:'/api/search/titles',
  next:'/api/feed?limit=12',modern:'/api/feed?limit=12&collection=modern'
};
const mixed=['feed','movies','next','feed','gallery','modern','next','editor','official','movies'];
const round=x=>Number(x.toFixed(2));
const sessions=Array.from({length:Math.max(...sizes)},()=>({cookie:'',cursor:null,shown:new Set()}));
function call(port,path,body,session) {
  return new Promise((resolve,reject)=>{
    const headers={};
    if(session?.cookie)headers.cookie=session.cookie;
    if(body)Object.assign(headers,{'content-type':'application/json','content-length':body.length});
    const req=request({host,port,agent,path,method:body?'POST':'GET',headers,signal:AbortSignal.timeout(12000)},r=>{
      if(session && r.headers['set-cookie'])session.cookie=r.headers['set-cookie'][0].split(';')[0];
      const parts=[];
      r.on('data',chunk=>parts.push(chunk));
      r.on('error',reject);
      r.on('end',()=>resolve({status:r.statusCode,body:Buffer.concat(parts),timing:r.headers['server-timing']}));
    });
    req.on('error',reject); req.end(body);
  });
}
async function seed() {
  for(let i=0;i<sessions.length;i++){
    if(!len)assert.equal((await call(web,'/api/jobs',undefined,sessions[i])).status,200);
    for(const vote of votes(i).reverse()){
      const r=await call(web,'/api/movies/signals',Buffer.from(JSON.stringify(vote)),sessions[i]);
      assert.equal(r.status,200);
    }
  }
}
function check(kind,data,s) {
  if(kind==='discover')return data.playable?.total>=1 && data.head?.items?.length>0;
  const rows=data.items||data.clips;
  if(!Array.isArray(rows)||!rows.length)return false;
  const keys=rows.map(x=>x.jobId?x.jobId+':'+x.id:x.id);
  if(new Set(keys).size!==rows.length)return false;
  if(kind==='rank'||kind==='feed'||kind==='next'){
    if(data.page?.total!==count||keys.length!==Math.min(12,count-(kind==='next'?s.shown.size:0)))return false;
    if(kind==='feed') { s.cursor=null; s.shown.clear(); }
    if(kind==='feed'||kind==='next'){
      if(keys.some(k=>s.shown.has(k)))return false;
      for(const k of keys)s.shown.add(k);
      s.cursor=data.page.nextCursor;
      if(!s.cursor)s.shown.clear();
    }
  }
  if(kind==='cinema'||kind==='premieres')return keys.length===9 &&
    rows.every(x=>x.scenes?.length>0 && x.display?.length===32 && (kind!=='premieres'||x.year>=2024));
  if(kind==='titles')return keys.length===4 && rows.every(x=>/дюна|dune/i.test((x.ruTitle||'')+' '+x.title));
  if(kind==='modern')return keys.length===Math.min(12,data.page?.total) && rows.every(x=>x.display?.length===24);
  if(kind==='movies'||kind==='official')return keys.length===24;
  const projection=kind.endsWith('Cards');
  const size={second:24,hints:6,compare:10}[kind.replace(/Cards$/,'')];
  if(size)return keys.length===size&&Array.isArray(data.showcase)!==projection&&Array.isArray(data.profile)&&
    (projection?!Object.hasOwn(data,'videoRanking'):Object.hasOwn(data,'videoRanking'));
  return true;
}
async function one(kind,i){
  const s=sessions[i],direct=['rank','discover'].includes(kind);
  const route=routes[kind];
  assert(route,kind);
  const path=kind==='next' && s.cursor?route+'&cursor='+s.cursor:route;
  const payload=direct?prepared[i%prepared.length][route]:
    kind==='titles'?Buffer.from(JSON.stringify({query:'Дюна'})):undefined;
  const start=performance.now();
  try{
    const r=await call(direct?java:web,path,payload,direct?null:s);
    const ms=performance.now()-start;
    if(r.status!==200)return {ms,code:String(r.status),kind};
    if(!check(kind,JSON.parse(r.body),s))return {ms,code:'invalid',kind};
    return {ms,code:'ok',kind,bytes:r.body.length,tx:payload?.length||0,timing:r.timing};
  }catch(e){return {ms:performance.now()-start,code:e.code||e.name,kind}}
}
function metrics(samples) {
  const sorted=samples.toSorted((a,b)=>a-b);
  if(!sorted.length)return null;
  const q=p=>round(sorted[Math.ceil(p*sorted.length)-1]);
  return {p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};
}
function resources() {
  const result={};
  for(const name of ['jpid','npid'])if(v[name]){
    const pid=integer(v[name],2,2**31-1);
    const stat=readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1].split(' ');
    result[name]={ticks:Number(stat[11])+Number(stat[12]),rssMiB:round(Number(stat[21])/256)};
  }
  return result;
}
async function run(kind,clients,steps,rate) {
  if(!steps)return;
  const before=resources(),t0=performance.now();
  const results=[],missed=[];
  // Rotation per viewer keeps every user moving even at multiples of the mix length.
  for(const s of sessions){ s.cursor=null; s.shown.clear(); }
  const pick=(j,i)=>kind==='mixed'?mixed[(rate?j:Math.floor(j/clients)+i)%mixed.length]:kind;
  if(rate){
    const ongoing=new Set(),idle=Array.from({length:clients},(_,i)=>i);
    for(let j=0;j<steps;j++){
      const target=t0+1000*j/rate;
      const delay=target-performance.now();
      if(delay>0)await new Promise(r=>setTimeout(r,delay));
      const i=idle.shift();
      if(i==null){missed.push(j);continue}
      const offset=Math.max(0,performance.now()-target);
      const p=one(pick(j,i),i).then(r=>{results.push({...r,ms:r.ms+offset});idle.push(i);ongoing.delete(p)});
      ongoing.add(p);
    }
    await Promise.all(ongoing);
  }else{
    await Promise.all(Array.from({length:clients},async(_,i)=>{
      for(let j=i;j<steps;j+=clients)results.push(await one(pick(j,i),i));
    }));
  }
  const elapsedMs=performance.now()-t0, use=resources();
  for(const name of Object.keys(use)){
    use[name].ticks-=before[name].ticks;
    use[name].startMiB=before[name].rssMiB;
  }
  const valid=results.filter(r=>r.code==='ok');
  const counters={};
  for(const r of results)counters[r.code]=(counters[r.code]||0)+1;
  if(missed.length)counters.overCapacity=missed.length;
  const mean=k=>Math.round(valid.reduce((acc,r)=>acc+r[k],0)/Math.max(valid.length,1));
  const timing={};
  for(const r of valid)for(const m of r.timing?.matchAll(/([\w-]+);dur=([\d.]+)/g)??[])
    (timing[m[1]]??=[]).push(Number(m[2]));
  return {kind,clients,scheduled:steps,rate:rate||null,status:counters,elapsedMs:round(elapsedMs),
    successfulRps:round(valid.length*1000/elapsedMs),okMs:metrics(valid.map(r=>r.ms)),
    allMs:metrics(results.map(r=>r.ms)),reqBytes:mean('tx'),resBytes:mean('bytes'),use,
    serverMs:Object.fromEntries(Object.entries(timing).map(([k,ms])=>[k,metrics(ms)]))};
}
try{
  await fixtures();
  if(scenarios.some(x=>!['rank','discover'].includes(x)))await seed();
  console.log(JSON.stringify({variant:v.variant,scenes:count,sources:jobs.length,requests:n,warm,clients:sizes,
    votes:len,date:new Date(),node:process.version,payloadBytes:Object.fromEntries(Object.entries(prepared[0]).map(([k,b])=>[k,b.length]))}));
  for(const scenario of scenarios) {
    assert(scenario==='mixed'||routes[scenario]);
    await run(scenario,Math.min(4,Math.max(...sizes)),warm);
    for(const k of sizes){
      const row=await run(scenario,k,n,v.rate?integer(v.rate,1,300):null);
      console.log(JSON.stringify(row));
    }
  }
}finally{agent.destroy()}
