import test from 'node:test';
import assert from 'node:assert/strict';
import {candidate,createRanker} from './ranker.mjs';
import {publicSnapshot} from './scene-index.mjs';

const vector=Array.from({length:512},(_,i)=>i%7-3);
const clip={id:'c01',start:0,end:8,quality:.6,appeal:.7,
  videoEmbedding:vector,imageEmbedding:vector,textEmbedding:vector};
const source={id:'demo',demo:true,title:'No title in the index'};
const load=()=>({clips:[clip]});
const engines={movies:'cinatra-core/movies-v2',clips:'cinatra-core/scenes-v2',
  draft:'cinatra-core/draft-v1',discovery:'cinatra-core/discovery-v1',
  briefLexicon:'cinatra-core/brief-lexicon-v1'};

test('public snapshot is reproducible, excludes viewer-specific data and refuses mutable sources',()=>{
  const {bytes,handle}=publicSnapshot([source],load,candidate);
  assert.match(handle.revision,/^[0-9a-f]{64}$/);
  assert.equal(handle.size,1);
  assert.ok(!bytes.includes(source.title));
  assert.deepEqual(bytes,publicSnapshot([{...source,title:'renamed'}],load,candidate).bytes);
  for(const overrides of [{demo:false},{private:true},{shared:true},{publication:{}},{studioOnly:true},{allowed:[]}]){
    assert.throws(()=>publicSnapshot([{...source,...overrides}],load,candidate));
  }
  assert.throws(()=>publicSnapshot([source,source],load,candidate));
  assert.throws(()=>publicSnapshot([source],()=>({clips:[{...clip,videoEmbedding:null}]}),candidate));
});

function fixture(){
  const handle=publicSnapshot([source],load,candidate).handle;
  const state={revision:handle.revision,size:1,fail:0};
  const calls=[];
  const client=createRanker('http://test',async(url,{body})=>{
    if(url.endsWith('/health'))return Response.json({ok:true,engines,sceneIndex:state});
    const {index,candidates}=JSON.parse(body);
    calls.push({index,candidates});
    if(state.fail){const status=state.fail;state.fail=0;return new Response(null,{status})}
    const inline=candidates.map(c=>c.id);
    const ids=index?index.order.map(k=>k===0?'demo:c01':inline.shift()):inline;
    return Response.json({engine:engines.clips,items:ids.map(id=>({
      id,score:.5,affinity:0,seen:0,selected:false,disliked:false,reason:'review'
    }))});
  });
  client.mountLibrary([source],load);
  return {client,state,calls};
}

test('only the mounted object can use an ordinal and all private rows preserve order',async()=>{
  const {client,calls,state}=fixture();
  const pub=candidate(source,clip,'feed');
  const other=candidate({id:'job'},clip,'feed');
  const cold=candidate(source,{...clip},'feed');
  await client.health();
  assert.equal(client.state().indexedScenes,1);
  await client.scenes('feed',[other,pub],[],[]);
  assert.deepEqual(calls[0],{index:{revision:state.revision,order:[-1,0]},candidates:[other]});
  await client.scenes('feed',[cold],[],[]);
  assert.ok(!calls[1].index);
  state.size=123;
  await client.health();
  assert.equal(client.state().indexedScenes,0);
  await client.scenes('feed',[pub],[],[]);
  assert.ok(!calls[2].index);
});

test('replaced shard causes exactly one inline replay and other errors never replay',async t=>{
  t.mock.method(console,'warn',()=>{});
  const {client,calls,state}=fixture();
  const pub=candidate(source,clip,'feed');
  await client.health();
  state.fail=409;
  // Only the first request fails, then the old snapshot is eligible to retry.
  const attempt=client.scenes('feed',[pub],[],[]);
  await attempt;
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1].candidates,[pub]);
  assert.equal(client.state().indexedScenes,0);
  await client.health();
  state.fail=503;
  await assert.rejects(client.scenes('feed',[pub],[],[]),{status:503});
  assert.equal(calls.length,3);
});

test('preview projection requires negotiation, one representative per source and the original count',async()=>{
  const rows=[candidate(source,clip,'feed'),candidate(source,{...clip,id:'c02'},'feed'),
    candidate({...source,id:'other'},clip,'feed')];
  const item=c=>({id:c.id,score:.5,affinity:0,seen:0,selected:false,disliked:false,reason:'test'});
  const slate={sources:[],shortlist:0,finalists:0,selected:0};
  for(const mode of ['legacy','enabled','omitted','duplicate','overflow']){
    const client=createRanker('http://test',async(url,{body})=>{
      if(url.endsWith('/health'))return Response.json({ok:true,engines,scenePreview:mode!=='legacy'});
      assert.equal(JSON.parse(body).preview,mode==='legacy'?undefined:true);
      const previews=mode==='legacy'?rows:mode==='omitted'?[rows[0]]:mode==='duplicate'?rows:[rows[0],rows[2]];
      return Response.json({engine:engines.clips,items:previews.map(item),slate,
        ...(mode==='legacy'?{}:{available:mode==='overflow'?4:3})});
    });
    await client.health();
    const load=()=>client.scenes('feed',rows,[],[],{movieOrder:[],preview:true});
    if(['omitted','duplicate','overflow'].includes(mode))await assert.rejects(load);
    else assert.equal((await load()).items.length,mode==='legacy'?3:2);
  }
});
