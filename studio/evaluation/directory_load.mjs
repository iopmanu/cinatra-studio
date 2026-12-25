// Replay a fixed, public set of queries on a disposable local web instance.
// No catalogue mutations, film activity or contact with external providers.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

const port=Number(process.argv[2]);
assert(Number.isSafeInteger(port)&&port>=1024&&port<65536&&port!==3000,'Specify a local test instance');
const root='http://127.0.0.1:'+port;
const prompts=['Матрица','Терминатор','красная таблетка','Back to the Future',
 'космический сигнал','Полёт дракона','The Godfather','Интерстеллар',
 'The Matrix','Neo','The Red Pill or The Blue Pill','Smith','Робот в городе','Джокер','встреча с отцом','Дюна'];
const expected=new Map();
async function call(cookie,i,literalOnly){
  const query=prompts[i%prompts.length],distinct=i%(2*prompts.length)>=prompts.length;
  const body=JSON.stringify({query,distinct,literalOnly,limit:8});
  const start=performance.now();
  const res=await fetch(root+'/api/search/directory',{method:'POST',body,redirect:'error',
    headers:{cookie,'Content-Type':'application/json'},signal:AbortSignal.timeout(20000)});
  assert.equal(res.status,200);
  const data=await res.json();
  const elapsed=performance.now()-start;
  assert.equal(data.dense,!literalOnly,'Unexpected fallback');
  assert.equal(data.items.length,Math.min(data.total,8));
  assert.equal(data.more,data.total>8);
  const ids=data.items.map(r=>r.scene.videoId);
  assert.equal(new Set(ids).size,ids.length);
  if(distinct)assert.equal(new Set(data.items.map(r=>r.movieId)).size,ids.length);
  if(literalOnly)assert(data.items.every(r=>r.literal));
  const product=JSON.stringify([data.total,ids]);
  if(expected.has(body))assert.equal(expected.get(body),product);
  else expected.set(body,product);
  return elapsed;
}

const cookies=[];
for(let i=0;i<12;i++){
  const session=await fetch(root+'/api/movies?limit=1',{redirect:'error'});
  assert(session.ok);
  await session.arrayBuffer();
  const value=session.headers.get('set-cookie')?.split(';')[0];
  assert(value);
  cookies.push(value);
}
assert.equal(new Set(cookies).size,12);

async function bench(clients,total,literalOnly){
  const times=[];
  let count=0;
  const start=performance.now();
  await Promise.all(cookies.slice(0,clients).map(async cookie=>{
    for(;;){
      const i=count++;
      if(i>=total)break;
      times.push(await call(cookie,i,literalOnly));
    }
  }));
  const seconds=(performance.now()-start)/1000;
  times.sort((a,b)=>a-b);
  const pct=k=>Number(times[Math.ceil(k*total)-1].toFixed(1));
  assert.equal(times.length,total);
  return {mode:literalOnly?'words':'hybrid',clients,total,rps:+(total/seconds).toFixed(1),
    ms:{p50:pct(.5),p95:pct(.95),p99:pct(.99),max:pct(1)}};
}
const health=async()=> (await fetch(root+'/api/health',{redirect:'error'})).json();
const before=await health();
assert(before.directorySearch);
const first=await call(cookies[0],1,false);
const samples=[];
for(const literal of [true,false])await bench(4,64,literal);
for(const clients of [1,6,12]){
  for(const literal of [true,false])samples.push(await bench(clients,clients===1?128:384,literal));
}
const after=await health();
assert.equal(after.directoryWorker,'ready');
console.log(JSON.stringify({engine:before.directoryWorker,firstRequestMs:+first.toFixed(1),samples,
  consistentCases:expected.size,errors:0},null,2));
