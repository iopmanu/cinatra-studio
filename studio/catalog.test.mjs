import assert from 'node:assert/strict';
import test from 'node:test';
import {aliasIds,movieProfile,activeSelections} from './catalog.mjs';
import {candidate,encodeVector,createRanker} from './ranker.mjs';

const jobId='film',sources=new Map([['film','1'],['other','2']]);
const events=(...names)=>names.map(type=>({jobId,clipId:'c01',type}));
test('Russian search ignores case and punctuation, exact and prefix matches first',()=>{
  assert.equal(aliasIds('МАТР')[0],'2571');
  assert.equal(aliasIds('Крестный отец')[0],'858');
  assert.equal(aliasIds('ВАЛЛ И')[0],'60069');
  assert.equal(aliasIds('Начало')[0],'79132');
  assert.deepEqual(aliasIds('Inception'),[]);
  assert.deepEqual(aliasIds('1'),[]);
});
test('Manual decisions override implicit ones for the same title',()=>{
  const result=movieProfile([{id:'1',weight:-1}],events('open','finish','select'),sources);
  assert.deepEqual(result,[{id:'1',weight:-1,origin:'manual'}]);
});
test('A click cannot count as an explicit film decision; replay does not inflate it',()=>{
  const p=(...types)=>movieProfile([],events(...types),sources)[0].weight;
  assert.equal(p('open'),p('open','open'));
  assert.ok(p('finish','open')>p('open'));
  assert.ok(p('dislike','finish','open')<0);
  assert.ok(p('select','dislike')>0);
  assert.deepEqual(movieProfile([],events('undislike','dislike'),sources),[]);
});
test('Excluded sources have no effect, selections are unique within jobs',()=>{
  assert.deepEqual(movieProfile([],events('open'),new Map()),[]);
  assert.equal(activeSelections(events('select','select'),jobId),1);
  assert.equal(activeSelections(events('dislike','select'),jobId),0);
  assert.equal(activeSelections(events('select'),'other'),0);
});
test('320 film maximum, repeated interactions do not exceed implicit threshold',()=>{
  const rows=Array.from({length:330},(_,i)=>({...events('finish')[0],clipId:'c'+i}));
  assert.equal(movieProfile([],rows,sources)[0].weight,.9);
  assert.equal(movieProfile(rows.map((r,i)=>({id:String(i+5),weight:1})),rows,sources).length,320);
});
test('Explicit decisions still win at the boundary of the extended profile',()=>{
  const manual=Array.from({length:319},(_,i)=>({id:String(i+10),weight:1}));
  const rows=[...events('finish'),{...events('select')[0],jobId:'other'}];
  assert.equal(movieProfile(manual,rows,sources).at(-1).origin,'clips');
  manual.push({id:'1',weight:-1});
  const profile=movieProfile(manual,rows,sources);
  assert.equal(profile.length,320);
  assert.deepEqual(profile.at(-1),{id:'1',weight:-1,origin:'manual'});
  assert.ok(!profile.some(m=>m.id==='2'));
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
  const item={id:'1',title:'Toy Story',genres:[],sourceScore:.65};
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
