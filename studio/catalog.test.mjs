import assert from 'node:assert/strict';
import test from 'node:test';
import {observations,activeSelections,movieYears} from './catalog.mjs';
import {candidate,encodeVector,createRanker} from './ranker.mjs';

const jobId='film',sources=new Map([['film',{sourceId:'1',status:'ready'}]]);
const events=(...names)=>names.map(type=>({jobId,clipId:'c01',type}));
test('only the identifiers and actions of authorized movies reach discovery',()=>{
  assert.deepEqual(observations(events('open'),new Map()),[]);
  assert.deepEqual(observations([{...events('finish')[0],owner:'private',at:12}],sources),
    [{id:'film:c01',movieId:'1',type:'finish'}]);
  assert.equal(activeSelections(events('select','select'),jobId),1);
  assert.equal(activeSelections(events('dislike','select'),jobId),0);
  assert.equal(activeSelections(events('select'),'other'),0);
});
test('discovery cannot return foreign references, votes or playable films',async()=>{
  const payload={mode:'gallery',votes:[],examples:[]};
  for(const patch of [{references:['private']},{movieOrder:['999']},{items:[{id:'1',weight:1}]}]){
    const client=createRanker('http://test',async()=>Response.json({
      engine:'cinatra-core/discovery-v1',items:[],references:[],movieOrder:[],...patch}));
    await assert.rejects(client.discover(payload),{status:503});
  }
});
test('Compact transfer preserves signed normalized directions and vector dimensions',()=>{
  const vec=Array.from({length:512},(_,i)=>Math.sin(i/7));
  const bytes=Buffer.from(encodeVector(vec),'base64');
  assert.equal(bytes.length,512);
  assert.ok(vec.every((v,i)=>Math.abs(bytes.readInt8(i)/127-v)<.005));
  assert.throws(()=>encodeVector([3,4]));
  assert.throws(()=>encodeVector([...vec.slice(1),NaN]));
});
test('No frames, titles, descriptions or embeddings in editorial payload',()=>{
  const c=candidate({id:'abc',title:'hidden'},{id:'c01',start:0,end:2,appeal:.6,quality:.7,imageEmbedding:[1]},'editor');
  assert.equal(c.id,'abc:c01');
  assert.equal(c.image,'');
  assert.equal(c.sourceScore,.5);
  assert.ok(!JSON.stringify(c).includes('hidden'));
});
test('Never accept partial data from an incompatible ranker',async()=>{
  const s=createRanker('http://test',async()=>Response.json({engine:'wrong',items:[{id:'c1',score:12}]}));
  await assert.rejects(s.scenes('editor',[{id:'c1'}],[],[]),{status:503});
  await assert.rejects(s.movies(),{status:503});
});
test('Java only gets matching events; rejects repeated scene IDs in responses',async()=>{
  const s=createRanker('http://test',async(url,params)=>{
    const body=JSON.parse(params.body);
    assert.equal(body.events.length,1);
    assert.deepEqual(Object.keys(body.events[0]),['id','type','ageSec']);
    const item={id:'film:c01',score:.4,reason:'sample',affinity:0,seen:1,selected:false,disliked:false};
    return Response.json({engine:'cinatra-core/scenes-v2',items:[item,item]});
  });
  await assert.rejects(s.scenes('feed',[{id:'film:c01'}],[...events('open'),{jobId:'other',clipId:'c01',type:'open'}],[]),{status:503});
});
test('Metadata cache never reuses personalized results',async()=>{
  let requests=0;
  const s=createRanker('http://test',async(url,params)=>{
    requests++;
    const body=JSON.parse(params.body);
    return Response.json({engine:'cinatra-core/movies-v2',available:true,total:1,genres:['Drama'],items:[{id:'1',title:'Toy Story',genres:[],sourceScore:.65,score:body.signals.length ? .9:.65}]});
  });
  assert.equal((await s.source('1')).score,.65);
  assert.equal((await s.movies({signals:[{id:'2',weight:1}]})).items[0].score,.9);
  assert.equal((await s.source('1')).score,.65);
  assert.equal(requests,2);
});

test('Identical scene labels never share vector data or film preferences across jobs',()=>{
  const analysis=sign=>Object.freeze({id:'c01',imageEmbedding:Object.freeze(Array(512).fill(sign))});
  const a=analysis(1), b=analysis(-1);
  const first=candidate({id:'one',sourceId:'1'},a,'feed');
  const second=candidate({id:'two',sourceId:'2'},b,'feed');
  assert.notEqual(first.image,second.image);
  assert.equal(first.image,encodeVector(a.imageEmbedding));
  assert.equal(second.image,encodeVector(b.imageEmbedding));
  const sameFrames=candidate({id:'three',sourceId:'3'},a,'feed');
  assert.equal(sameFrames.image,first.image);
  assert.equal(sameFrames.movieId,'3');
  assert.equal(candidate({id:'one'},a,'editor').image,'');
});
test('A structurally valid response from a different engine fails closed',async()=>{
  const s=createRanker('http://test',async()=>Response.json({
    engine:'cinatra-core/movies-v1',available:true,genres:[],total:0,items:[]
  }));
  await assert.rejects(s.movies(),{status:503});
});

test('Similar films use the seed alone and cannot be confused with a personal top ten',async()=>{
  const item={id:'1',title:'Toy Story',ruTitle:'История игрушек',genres:[],sourceScore:.65};
  const request=async (url,{body})=>{
    const params=JSON.parse(body);
    assert.deepEqual(params,{similarTo:'2571',limit:10});
    return Response.json({engine:'cinatra-core/movies-v2',similarTo:'2571',available:true,
      total:1,genres:[],items:[item]});
  };
  const client=createRanker('http://test',request);
  const result=await client.movies({similarTo:'2571',limit:10,signals:[{id:'1',weight:-1}]});
  assert.equal(result.items[0].ruTitle,'История игрушек');
  const stale=createRanker('http://test',async()=>Response.json({
    engine:'cinatra-core/movies-v2',available:true,total:1,genres:[],items:[item]
  }));
  await assert.rejects(stale.movies({similarTo:'2571'}),{status:503});
});

test('Watchlist metadata is ordered by requested ID even if the ranker reorders it',async()=>{
  const client=createRanker('http://test',async()=>Response.json({
    engine:'cinatra-core/movies-v2',available:true,total:2,genres:[],items:
    ['1','2'].map(id=>({id,title:'Film '+id,genres:[],sourceScore:.6}))
  }));
  assert.deepEqual((await client.lookupMovies(['2','1','3'])).map(f=>f.id),['2','1']);
  assert.deepEqual((await client.lookupMovies(['1','2'])).map(f=>f.id),['1','2']);
});

test('years are inclusive four-digit bounds, present at most once',()=>{
  const read=q=>movieYears(new URLSearchParams(q));
  assert.deepEqual(read('since=2020'),{since:2020,until:undefined});
  assert.deepEqual(read('until=2010'),{since:undefined,until:2010});
  assert.deepEqual(read('since=2020&until=2020'),{since:2020,until:2020});
  for(const q of ['since=2021&until=2020','since=','since=2021&since=2021','until=0099',
    'until=20x3','since=2020.0','until=-1000','since=+2020','until=2002&until=2001'])
    assert.throws(()=>read(q),{status:400});
});

test('an older or malformed ranker cannot silently ignore a release interval',async()=>{
  for(const year of [null,undefined,1999,2024,2020,'2020']){
    const client=createRanker('http://test',async (url,options)=>{
      const request=JSON.parse(options.body);
      assert.equal(request.since,2020);
      assert.equal(request.until,2023);
      return Response.json({engine:'cinatra-core/movies-v2',available:true,genres:[],total:1,
        items:[{id:'1',title:'Test',year,genres:[],sourceScore:.1}]});
    });
    const request=client.movies({since:2020,until:2023});
    if(year===2020)assert.equal((await request).items[0].year,2020);
    else await assert.rejects(request,{status:503});
  }
});
