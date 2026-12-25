import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogInventory,indexReleases} from './official.mjs';
import {createRanker} from './ranker.mjs';

function fixture(){
  const ids=Array.from({length:230},(_,i)=>String(i+1));
  const records=[...ids,'1','2'].map((movieId,i)=>({
    movieId, videoId:'publisher'+String(i).padStart(3,'0'), studio:'Studio',
    site:'rt',slug:'movie_'+movieId,title:'Scene '+i,
  }));
  const releases=indexReleases(records);
  const seen=[];
  let valid=new Set(ids),revision=1;
  const client={
    catalogVersion:()=>revision,
    async movies(input){
      seen.push(input);
      const filtered=(input.lookup??input.eligibleIds).filter(id=>valid.has(id));
      return {available:true,total:filtered.length,items:filtered.slice(0,input.limit).map(id=>({
        id,year:id==='1'?2021:1995,
      }))};
    },
  };
  return {ids,records,releases,seen,client,inventory:catalogInventory(releases,client),
    install:keys=>{valid=new Set(keys);revision++}};
}

test('count the installed films before per-viewer exclusions, preserve independently searchable releases',async()=>{
  const {ids,releases,inventory,install,seen}=fixture();
  const [full,other]=await Promise.all([inventory(),inventory()]);
  assert.equal(full,other);
  assert.equal(full.filmCount,230);
  assert.equal(full.sceneCount,232);
  assert.equal(seen.length,1);
  assert.equal(seen[0].limit,1);
  install(['1','199','205']);
  const [part,shared]=await Promise.all([inventory(),inventory()]);
  assert.equal(part,shared);
  assert.equal(seen.length,5); // one count, then 100 + 100 + 30
  assert.deepEqual(seen.slice(2).flatMap(q=>q.lookup),ids);
  assert.equal(part.filmCount,3);
  assert.equal(part.sceneCount,4);
  assert.equal(part.recent,1);
  assert.equal(part.contains('2'),false);
  assert.equal(part.contains('1'),true);
  assert.deepEqual(part.directory,{films:230,scenes:232});
  assert.deepEqual(part.eligible([{filmKey:'movie:199'},{filmKey:'movie:2'}]),['1','205']);
  assert.deepEqual(part.eligible([]),['1','199','205']);
  assert.deepEqual(releases.eligible([]),ids);
  const page=part.annotate({items:[{id:'1'}],total:1});
  assert.equal(page.items[0].officialCount,2);
  assert.equal(page.officialTotal,3);
  assert.equal(page.officialScenes,4);
  assert.equal(page.directoryTotal,230);
  install([]);
  const empty=await inventory();
  assert.equal(empty.filmCount,0);
  assert.equal(empty.sceneCount,0);
  assert.deepEqual(empty.eligible([]),[]);
  assert.equal(seen.length,6);
  install(ids);
  assert.equal((await inventory()).filmCount,230);
});

test('do not cache an incomplete, incorrect, or stale projection',async()=>{
  for(const row of ['wrong','1',null]){
    const {client,inventory,install}=fixture();
    install(['1','2']);
    const request=client.movies;
    client.movies=async input=>{
      const data=await request(input);
      if(input.lookup&&data.items.length){
        if(row===null)data.items.pop();
        else data.items[1].id=row;
      }
      return data;
    };
    await assert.rejects(inventory(),{status:503});
    client.movies=request;
    assert.equal((await inventory()).filmCount,2);
  }
  const {inventory,install}=fixture();
  const old=inventory();
  install(['42']);
  const latest=inventory();
  await assert.rejects(old,{status:503});
  assert.deepEqual((await latest).eligible([]),['42']);
  assert.equal(await latest,await inventory());
});

test('a lookup larger than the 1024-entry public metadata cache retains order, including concurrent readers',async()=>{
  const ids=Array.from({length:1555},(_,i)=>String(i+1));
  let calls=0;
  const client=createRanker('http://test',async (_,opts)=>{
    const {lookup}=JSON.parse(opts.body);
    assert.ok(lookup.length<=100);
    calls++;
    const items=lookup.filter(id=>id!=='42').reverse().map(id=>({id,title:'Movie',genres:[],sourceScore:.5}));
    return Response.json({engine:'cinatra-core/movies-v2',genres:[],available:true,total:items.length,items});
  });
  await client.lookupMovies(['1','2','42']);
  const reverse=ids.toReversed();
  const [left,right]=await Promise.all([client.lookupMovies([...ids,'1','42']),client.lookupMovies(reverse)]);
  assert.equal(calls,33);
  assert.deepEqual(left.map(m=>m.id),ids.filter(id=>id!=='42'));
  assert.deepEqual(right.map(m=>m.id),reverse.filter(id=>id!=='42'));
});
