import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createOrderPreview} from './learned.mjs';
import {createRanker} from './ranker.mjs';

const now=1740000000000,day=86400;
// Synthetic replies deliberately differ from the deployed examples.
const profiles={
  animation:{signals:[{id:'1',weight:1},{id:'9001',weight:-1}],ageSeconds:500,gapSeconds:10},
  thriller:{signals:[{id:'9002',weight:1}],ageSeconds:90,gapSeconds:0}
};
const profilesUrl='http://ranker/v2/example-profiles';
function page(policy){
  const items=Array.from({length:10},(_,i)=>{
    const rank=i+1,before=policy==='learned'&&rank===1?11:rank;
    const movie={id:before===2?'318':String(10000+before),title:'Film '+before,ruTitle:before===2?'Побег из Шоушенка':null,year:1999,
      genres:['Drama'],ratingsCount:20,rating:4.2,sourceScore:.7,score:.6,
      reason:'Популярное',reasonMovieId:null,reasonCount:null,
      baseRank:before+42,rank:before,channels:['popular'],extra:'secret'};
    return {rank,movie,extra:'secret'};
  });
  return {engine:'cinatra-core/movies-learned-v1',policy,pool:15,total:15,items,extra:'secret'};
}
function setup(t,change=()=>{}){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  // Deliberately no clip history tables here.
  db.exec('CREATE TABLE opinions(owner TEXT,movie TEXT,weight INTEGER,at INTEGER,PRIMARY KEY(owner,movie))');
  const insert=db.prepare('INSERT INTO opinions VALUES (?,?,?,?)');
  const vote=(id,weight,elapsed,owner='private-owner')=>insert.run(owner,id,weight,now-elapsed);
  const calls=[];
  const client=createRanker('http://ranker',async (url,{method,headers,body})=>{
    if(url===profilesUrl){
      calls.push({url,method,headers,body});
      return Response.json(profiles);
    }
    const payload=JSON.parse(body);
    calls.push({url,method,headers,payload});
    const reply=page('ageSeconds' in payload?'learned':'no-times');
    change(reply,payload);
    return Response.json(reply);
  });
  const preview=createOrderPreview(db,client,()=>now);
  const get=query=>preview('private-owner',new URLSearchParams(query));
  return {client,vote,calls,get};
}

test('mine is cold without recent explicit votes and never accepts a supplied history',async t=>{
  const {vote,calls,get}=setup(t);
  vote('1',1,7*day*1000);
  vote('2',1,-1000);
  vote('3',0,500);
  vote('4',.5,500);
  vote('5',-1,500,'other-owner');
  const cold={profile:'mine',policy:'cold',pool:0,signals:0,ranked:[],baseline:[]};
  assert.deepEqual(await get(),cold);
  assert.deepEqual(await get('profile=mine'),cold);
  for(const query of ['profile=','profile=constructor','profile=__proto__','profile=other',
    'profile=mine&profile=thriller','ageSeconds=1','profile=mine&signals=1','owner=other-owner']){
    await assert.rejects(get(query),{status:400});
  }
  assert.equal(calls.length,0);
});

test('both internal requests carry only the same signed votes, with aggregate elapsed times on one',async t=>{
  const {vote,calls,get}=setup(t);
  vote('20',1,3500);
  vote('21',-1,3500);
  vote('22',-1,7*day*1000-1);
  vote('23',1,0,'other-owner');
  const result=await get();
  const signals=[{id:'21',weight:-1},{id:'20',weight:1},{id:'22',weight:-1}];
  const request=payload=>({url:'http://ranker/v2/movies/learned',method:'POST',
    headers:{'content-type':'application/json'},payload});
  assert.deepEqual(calls,[request({signals,ageSeconds:7*day-1,gapSeconds:3,limit:10}),
    request({signals,limit:10})]);
  const {ranked,baseline,...header}=result;
  assert.deepEqual(header,{policy:'learned',profile:'mine',signals:3,pool:15});
  assert.equal(ranked.length,10);
  assert.equal(baseline.length,10);
  assert.equal(ranked[0].rank,1);
  assert.equal(ranked[0].movie.rank,11);
  assert.equal(ranked[0].movie.baseRank,53);
  assert.equal(baseline[0].movie.rank,1);
  for(const list of [ranked,baseline])assert.equal(list[1].movie.ruTitle,'Побег из Шоушенка');
  assert.doesNotMatch(JSON.stringify(result),/secret|private-owner|ageSeconds|gapSeconds|weight/);
});

test('the oldest of 320 retained votes bounds the age, and a zero-second gap is valid',async t=>{
  const {vote,calls,get}=setup(t);
  for(let i=0;i<=320;i++)vote(String(20000+i),i%2?-1:1,i*1000);
  assert.equal((await get()).signals,320);
  const {signals,ageSeconds,gapSeconds}=calls[0].payload;
  assert.equal(signals.length,320);
  assert.deepEqual(signals.at(-1),{id:'20319',weight:-1});
  assert.equal(ageSeconds,319);
  assert.equal(gapSeconds,0);
});

test('example profiles ignore existing votes, use illustrative times and never replace my profile',async t=>{
  const {vote,calls,get}=setup(t);
  vote('3',-1,0);
  for(const [profile,example] of Object.entries(profiles)){
    const result=await get('profile='+profile);
    assert.equal(result.profile,profile);
    assert.equal(result.signals,example.signals.length);
    assert.deepEqual(calls.at(-2).payload,{...example,limit:10});
    assert.deepEqual(calls.at(-1).payload,{signals:example.signals,limit:10});
  }
  assert.deepEqual(calls.filter(c=>c.method==='GET'),[{url:profilesUrl,method:'GET',headers:undefined,body:undefined}]);
  assert.equal((await get()).signals,1);
  assert.deepEqual(calls.at(-2).payload,{signals:[{id:'3',weight:-1}],limit:10,ageSeconds:0,gapSeconds:0});
});

test('profile metadata is validated before caching and concurrent retries share a single GET',async()=>{
  const bad=[{},null,...[{signals:[]},{signals:[{id:'1',weight:0}]},{signals:[{id:'0',weight:1}]},
    {signals:[{id:'1',weight:1},{id:'1',weight:-1}]},{ageSeconds:day*7+1},{gapSeconds:-1},
    {gapSeconds:501},{ageSeconds:null}].map(edit=>({...profiles,animation:{...profiles.animation,...edit}}))];
  let calls=0;
  const client=createRanker('http://ranker',async (url,options)=>{
    assert.equal(url,profilesUrl);
    assert.equal(options.method,'GET');
    assert.equal(options.body,undefined);
    calls++;
    return Response.json(bad.length?bad.shift():profiles);
  });
  const failures=bad.length;
  for(let i=0;i<failures;i++)await assert.rejects(client.exampleProfile('animation'),{status:503});
  const [first,second]=await Promise.all([client.exampleProfile('animation'),client.exampleProfile('thriller')]);
  assert.deepEqual(first,profiles.animation);
  assert.deepEqual(second,profiles.thriller);
  first.signals[0].weight=-1;
  assert.deepEqual(await client.exampleProfile('animation'),profiles.animation);
  assert.equal(calls,failures+1);
});

test('ranker rejects malformed votes and time ranges and projects extra fields away',async t=>{
  const {client,calls}=setup(t);
  const vote={id:'1',weight:1};
  for(const bad of [{signals:[]},{signals:[vote,vote]},{signals:[{id:'0',weight:1}]},
    {signals:[{id:'1',weight:.5}]},{signals:Array.from({length:321},(_,i)=>({id:String(i+1),weight:1}))},
    {ageSeconds:10},{gapSeconds:0},{ageSeconds:0,gapSeconds:1},{ageSeconds:1,gapSeconds:-1},
    {ageSeconds:1.5,gapSeconds:1},{ageSeconds:7*day+1,gapSeconds:0}]){
    await assert.rejects(client.learned({signals:[vote],...bad}),{status:503});
  }
  assert.equal(calls.length,0);
  await client.learned({signals:[{...vote,at:now}],owner:'secret',limit:500});
  assert.deepEqual(calls[0].payload,{signals:[vote],limit:10});
});

test('fallback policies preserve the original order',async t=>{
  for(const policy of ['arrivals','implicit','unknown']){
    const {get}=setup(t,(reply,body)=>{
      if('ageSeconds' in body)Object.assign(reply,page(policy));
    });
    const result=await get('profile=animation');
    assert.equal(result.policy,policy);
    assert.deepEqual(result.ranked,result.baseline);
  }
});

test('wrong engines, malformed pages and inconsistent comparisons fail closed',async t=>{
  t.mock.method(console,'warn',()=>{});
  for(const invalidate of [
    p=>p.engine='bad',p=>p.policy='no-times',p=>p.policy='unknown',
    p=>p.items.pop(),p=>p.items[1].movie.id=p.items[0].movie.id,
    p=>p.items[0].movie.id='1',p=>p.items[0].rank=2,
    p=>p.items[0].movie.rank=16,p=>p.items[1].movie.rank=11,
    p=>p.items[1].movie.id='900',p=>p.items[0].movie.channels=[],
    p=>p.items[0].movie.reasonMovieId='2',p=>p.items[0].movie.score=-1,
    p=>p.total=14,p=>p.total=p.pool=14,
  ]){
    const {get}=setup(t,(reply,body)=>{if('ageSeconds' in body)invalidate(reply)});
    await assert.rejects(get('profile=animation'),{status:503});
  }
});
