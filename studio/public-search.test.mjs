import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {join} from 'node:path';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createEncoder} from './search.mjs';
import {createDirectorySearch,directoryRevision,relatedKeys} from './public-search.mjs';
import {indexReleases} from './official.mjs';
import {createRanker} from './ranker.mjs';

const revision='a'.repeat(64);
const text='туман над городом';
const vector=Buffer.alloc(896,7).toString('base64');
const rows=['1','1','2','3'].map((movieId,k)=>({
  videoId:'public-id-ss'.slice(0,10)+k,movieId,studio:'Studio',title:'Scene '+k,
}));
const releases=indexReleases(rows,null,null,{},undefined,new Set(rows.map(s=>s.videoId)));
const titles={1:'Dawn',2:'Day',3:'Dusk'};

function setup(){
  const hidden=new Set(),requests=[],vectors=[];
  const meta={revision,size:4,width:896,references:4};
  const visibility={excludedIds:owner=>owner==='viewer'?[...hidden]:[]};
  const client={
    async health(){return {documents:meta}},
    async documents(payload){
      requests.push(payload);
      const blocked=new Set(payload.blocked),available=[];
      if(payload.reference)blocked.add(rows.find(r=>r.videoId===payload.reference).movieId);
      for(const {movieId,videoId} of rows){
        if(blocked.has(movieId))continue;
        if(payload.distinct)blocked.add(movieId);
        available.push({id:videoId,literal:!payload.reference,score:.6});
      }
      const end=payload.offset+payload.limit;
      return {items:available.slice(payload.offset,end),more:end<available.length,total:available.length,
        dense:!!(payload.vector||payload.reference),revision};
    },
  };
  const encoder={configured:true,async encode(query){vectors.push(query);return vector}};
  const api=createDirectorySearch({client,releases,titles,visibility,encoder,revision});
  const search=body=>api.find('viewer',{query:text,...body});
  return {api,search,requests,hidden,meta,encoder,vectors,client};
}

test('the index identity covers all library files and is portable',()=>{
  assert.match(directoryRevision(join(import.meta.dirname,'library')),/^[0-9a-f]{64}$/);
});

test('minimal data and stable non-overlapping pages in both modes',async()=>{
  const {search,requests,hidden,api}=setup();
  hidden.add('3');hidden.add('9000');
  const first=await search({limit:2});
  assert.deepEqual(first.items.map(x=>x.movieId),['1','1']);
  assert.equal(first.total,3);
  assert.equal(first.items[1].count,2);
  assert.deepEqual(first.scope,{movies:3,scenes:4});
  assert.equal(first.more,true);
  assert.equal(first.dense,true);
  for(const value of ['score',vector,text,'viewer'])assert.ok(!JSON.stringify(first).includes(value));
  assert.deepEqual(requests[0],{revision,text,vector,distinct:false,offset:0,limit:2,blocked:['3']});
  const last=await search({offset:2,limit:2,token:first.token});
  assert.deepEqual(last.items.map(x=>x.movieId),['2']);
  assert.equal(last.more,false);
  assert.equal(last.token,undefined);
  assert.equal((await search({distinct:true})).total,2);
  assert.equal((await api.find('other',{query:text})).total,4);
});

test('stale page or mid-flight rejection cannot reintroduce a hidden movie',async()=>{
  const {search,hidden,client,encoder}=setup();
  const {token}=await search({limit:1});
  const page={offset:1,limit:1,token};
  for(const change of [{distinct:true},{query:text+' утро'},{literalOnly:true},{token:'b'.repeat(43)}]){
    await assert.rejects(search({...page,...change}),{status:409});
  }
  encoder.configured=false;
  await assert.rejects(search(page),{status:409});
  encoder.configured=true;
  hidden.add('1');
  await assert.rejects(search(page),{status:409});
  const run=client.documents;
  client.documents=async payload=>{const res=await run(payload);hidden.add('2');return res};
  await assert.rejects(search({}),{status:409});
  assert.deepEqual((await search({})).items.map(x=>x.movieId),['3']);
});

test('reject malformed input before CPU work, bounded worker and literal fallback',async()=>{
  const {search,vectors,requests,encoder,meta}=setup();
  for(const bad of [{query:2},{query:'!!'},{query:'1'.repeat(241)},{query:' '},{distinct:1},{literalOnly:'1'},
    {token:null},{offset:2},{offset:-1},{offset:1.5},{limit:25},{limit:0},{jobId:'other'},{blocked:[]}]){
    await assert.rejects(search(bad),{status:400});
  }
  await assert.rejects(search({query:null}),{status:400});
  assert.equal(vectors.length,0);
  assert.equal(requests.length,0);
  assert.equal((await search({literalOnly:true})).dense,false);
  assert.equal(vectors.length,0);
  encoder.encode=async()=>{throw Object.assign(Error(),{status:503})};
  assert.equal((await search({})).dense,false);
  encoder.encode=async()=>{throw Object.assign(Error(),{status:429})};
  await assert.rejects(search({}),{status:429});
  meta.width=0;
  assert.equal((await search({})).dense,false);
  for(const data of [{width:1},{width:896,size:42},{size:4,revision:'old'}]){
    Object.assign(meta,data);
    await assert.rejects(search({}),{status:503});
  }
});

test('unknown ids, blocked items or duplicate groups fail closed',async()=>{
  const {client,search,hidden}=setup();
  const run=client.documents;
  client.documents=payload=>run({...payload,distinct:false,blocked:[]});
  await assert.rejects(search({distinct:true}),{status:503});
  hidden.add('1');
  await assert.rejects(search({}),{status:503});
  client.documents=async()=>({items:[{id:'not-in-list'}],total:1});
  await assert.rejects(search({}),{status:503});
});

test('read-only worker checks revision, width and order before returning a query vector',async t=>{
  for(const [rev,encoded] of [[revision,vector],['wrong',vector],[revision,Buffer.alloc(512,1).toString('base64')]]){
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),pid:5,
      kill(){this.killed=true}});
    let argv;
    const worker=createEncoder({folder:'test',directoryRevision:revision,launch:(_,args)=>{argv=args;return child}});
    t.after(()=>worker.stop());
    const task=worker.encode(text);
    assert.ok(argv[1].endsWith('/public_search.py'));
    assert.ok(!argv.includes(text));
    child.stdout.write(JSON.stringify({ready:true,revision:rev})+'\n');
    child.stdout.write(JSON.stringify({vector:encoded})+'\n');
    if(rev===revision&&encoded===vector)assert.equal(await task,vector);
    else await assert.rejects(task,{status:503});
  }
});

test('client checks completeness, monotonicity, identity, duplicates and unsupported modes',async()=>{
  const one={id:rows[0].videoId,literal:true,score:.4},two={id:rows[1].videoId,literal:false,score:.3};
  const response={items:[one,two],engine:'documents-v1',revision,total:3,more:true,dense:true};
  const call=(changes={},v=vector)=>createRanker('http://test',async url=>{
    assert.equal(url,'http://test/v2/documents');
    return Response.json({...response,...changes});
  }).documents({revision,text,vector:v,offset:0,limit:2,distinct:false,blocked:[]});
  assert.deepEqual(await call(),response);
  for(const bad of [{revision:'old'},{items:[two,one]},{engine:'wrong'},{total:1},{more:false},{dense:false},
    {items:[one,one]},{items:[one,{...two,id:'invalid'}]},{items:[one]},{items:[one,{...two,score:0}]}]){
    await assert.rejects(call(bad),{status:503});
  }
  await assert.rejects(call({dense:false},null),{status:503});
});

test('a public reference uses only the cached context and pages across distinct, allowed works',async()=>{
  const {api,requests,hidden,meta,vectors,client}=setup();
  const reference=rows[0].videoId,initial={reference,limit:1};
  const first=await api.find('viewer',initial);
  assert.deepEqual(requests[0],{revision,reference,distinct:true,offset:0,limit:1,blocked:[]});
  assert.equal(first.total,2);
  assert.equal(first.anchor.movieId,'1');
  assert.equal(first.anchor.scene.videoId,reference);
  assert.equal(first.items[0].movieId,'2');
  assert.equal(first.items[0].literal,false);
  const page={...initial,offset:1,token:first.token};
  assert.equal((await api.find('viewer',page)).items[0].movieId,'3');
  for(const [owner,body] of [['other',page],['viewer',{...page,reference:rows[1].videoId}]]){
    await assert.rejects(api.find(owner,body),{status:409});
  }
  hidden.add('2');
  await assert.rejects(api.find('viewer',page),{status:409});
  assert.deepEqual((await api.find('viewer',initial)).items.map(x=>x.movieId),['3']);
  hidden.add('1');
  await assert.rejects(api.find('viewer',initial),{status:404});
  hidden.clear();
  const run=client.documents;
  client.documents=async payload=>{const response=await run(payload);hidden.add('1');return response};
  await assert.rejects(api.find('viewer',initial),{status:409});
  assert.deepEqual(vectors,[]);
  meta.width=0;
  await assert.rejects(api.find('other',initial),{status:503});
});

test('a reference cannot be combined with user vectors, uploads, literal text or hidden sources',async()=>{
  const {api,requests,client,vectors}=setup();
  const reference=rows[0].videoId;
  for(const other of [{distinct:false},{query:text},{literalOnly:true},{reference:null},{reference:1},
    {reference:'demo'},{vector},{owner:'other'},{blocked:['1']}]) {
    await assert.rejects(api.find('viewer',{reference,...other}),{status:400});
  }
  await assert.rejects(api.find('viewer',{reference:'other-xx-id'}),{status:404});
  assert.equal(requests.length,0);
  assert.equal(vectors.length,0);
  for(const id of [reference,rows[1].videoId,'other-xx-id']){
    client.documents=async()=>({items:[{id,literal:false}],dense:true,total:1,more:false});
    await assert.rejects(api.find('viewer',{reference}),{status:503});
  }
});

test('transport rejects source echoes and literal-only responses on context requests',async()=>{
  const reference=rows[0].videoId;
  const call=(id,literal,dense=true)=>createRanker('http://test',async()=>Response.json({
    items:[{id,literal,score:.4}],engine:'documents-v1',revision,total:1,more:false,dense
  })).documents({revision,reference,offset:0,limit:2,distinct:true,blocked:[]});
  assert.equal((await call(rows[2].videoId,false)).items.length,1);
  await assert.rejects(call(reference,false),{status:503});
  await assert.rejects(call(rows[2].videoId,true),{status:503});
  await assert.rejects(call(rows[2].videoId,false,false),{status:503});
});

test('links require consistent dense metadata even when the ranker starts after the web process',t=>{
  const folder=mkdtempSync(join(tmpdir(),'scene-info-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  mkdirSync(join(folder,'official'));
  writeFileSync(join(folder,'official/contexts.json'),JSON.stringify({one:['',''],two:['act',''],three:['','story']}));
  const get=documents=>[...relatedKeys({library:folder,folder,revision,documents})];
  assert.deepEqual(get(),[]);
  writeFileSync(join(folder,'centers.json'),JSON.stringify({revision,width:896}));
  assert.deepEqual(get(),['two','three']);
  for(const mismatch of [{revision,width:0},{revision:'old',width:896},{revision,width:896,references:1}]){
    assert.deepEqual(get(mismatch),[]);
  }
  assert.deepEqual(get({revision,width:896,references:2}),['two','three']);
});
