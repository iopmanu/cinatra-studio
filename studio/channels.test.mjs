import assert from 'node:assert/strict';
import test from 'node:test';
import {movieChannel} from './catalog.mjs';
import {createDiscovery} from './discovery.mjs';
import {createRanker} from './ranker.mjs';

test('channel requires one known source, with no active search',()=>{
  const parse=query=>movieChannel(new URLSearchParams(query));
  assert.equal(parse('q=Matrix'),undefined);
  assert.equal(parse('q=&channel=titles&genre=Comedy&mode=popular'),'titles');
  assert.equal(parse('channel=playable&onlyClips=1'),'playable');
  assert.equal(parse('genre=Animation&channel=extension'),'extension');
  for(const invalid of ['','catalog','bad','titles&channel=titles','titles&channel=genre',
    'titles&q=Matrix','titles&q=&q=Matrix','titles%20','extension&q=Up','extension&channel=titles']){
    assert.throws(()=>parse('channel='+invalid),{status:400});
  }
});

test('source pages keep Java ranks, history, genre, playable scope and both unfiltered shelf requests',async()=>{
  const calls=[];
  const client=createRanker('http://test',async(_url,{body})=>{
    const input=JSON.parse(body);
    calls.push(input);
    if(_url.endsWith('/v2/discovery')){
      const lane={engine:'cinatra-core/movies-v2',available:true,genres:[],items:[],total:0};
      return Response.json({engine:'cinatra-core/discovery-v1',head:lane,playable:lane,items:[{id:'2',weight:1,origin:'manual'}],movieOrder:[],references:[]});
    }
    return Response.json({engine:'cinatra-core/movies-v2',available:true,genres:['Comedy'],
      items:[{id:'1',title:'Toy Story',sourceScore:.5,genres:['Comedy'],channels:['titles'],rank:34}],
      total:input.channel?1:99,retrieval:{pool:55,channels:[{id:'titles',count:1}]}});
  });
  client.lookupMovies=async()=>[{id:'2',title:'Jumanji'}];
  client.scenes=async()=>({items:[{id:'demo:c1'}],slate:{sources:[{key:'movie:1'}]}});
  const service=createDiscovery({client,history:()=>[],manual:()=>[{id:'2',weight:1}],
    visibility:{hidden:()=>[],library:()=>[{id:'demo',demo:true,status:'ready',sourceId:'1'}],current:()=>true},
    load:()=>({clips:[{id:'c1'}]})});
  for(const onlyClips of [false,true]){
    calls.length=0;
    const filters={channel:'titles',onlyClips,mode:onlyClips?'popular':'personal',offset:0,limit:10,
      genre:onlyClips?'Comedy':''};
    const result=await service.catalog('viewer',filters);
    const filtered=calls.filter(q=>Object.hasOwn(q,'channel'));
    assert.equal(filtered.length,1);
    assert.equal(filtered[0].channel,'titles');
    assert.equal(filtered[0].genre,filters.genre);
    assert.equal(filtered[0].mode,filters.mode);
    assert.deepEqual(filtered[0].eligibleIds,onlyClips?['1']:undefined);
    assert.deepEqual(filtered[0].signals,[{id:'2',weight:1}]);
    assert.equal(calls.filter(q=>!Object.hasOwn(q,'channel')).length,1);
    assert.equal(result.total,1);
    assert.equal(result.items[0].rank,34);
    assert.equal(result.retrieval.pool,55);
    assert.equal(result.profile[0].id,'2');
    assert.equal(result.showcase[0].sourceId,'1');
  }
});
