import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createEncoder,createSearch} from './search.mjs';
import {createVisibility} from './visibility.mjs';

const query='крылья в небе';
const vec=Array(512).fill(.125);
const packed=Buffer.alloc(512,5).toString('base64');
const clips=['c01','c02'].map((id,i)=>({id,title:'фрагмент '+i,start:5*i,end:5*i+5,quality:.7,appeal:.8,
  imageEmbedding:vec,videoEmbedding:vec,textEmbedding:vec,reason:'secret'}));
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);
    CREATE TABLE events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT)`);
  let now=1700000000000;
  const demo=id=>({id,status:'ready',title:'пример',sourceId:id==='three'?'3':'1',demo:true});
  const example=new Map(['one','two','three'].map(id=>[id,demo(id)]));
  example.set('excluded',{...demo('excluded'),studioOnly:true});
  const visibility=createVisibility(db,()=>example,{clock:()=>now,delayMs:1000});
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run('project','alice',now,
    JSON.stringify({id:'project',status:'ready',title:'secret.mov',description:'secret',credit:'secret'}));
  const load=()=>({clips});
  const seen=[];
  const encoder={encode:async text=>{assert.equal(text,query);return packed}};
  const calls=[];
  const client={async search(input){
    calls.push(input);
    return {items:input.candidates.slice(-1).map(c=>({id:c.id,score:.78,evidence:.67})),more:false};
  }};
  const {find}=createSearch({client,encoder,visibility,load,shown:()=>seen});
  return {find,calls,client,visibility,seen,tick:ms=>now+=ms,
    share:()=>visibility.changePublication('alice','project',{consent:true,title:'мой фильм',clipIds:['c02']},load),
    revoke:()=>visibility.changePublication('alice','project',null,load)};
}

test('explicit project search is owner only, global queries only see a live selection',async t=>{
  const f=fixture(t);
  await assert.rejects(f.find('bob',{query,jobId:'project'}),{status:404});
  assert.equal(f.calls.length,0);
  const own=await f.find('alice',{query,jobId:'project'});
  assert.equal(own.mode,'moments');
  assert.equal(own.scenes,2);
  assert.ok(own.items[0].editable);
  f.share();
  f.tick(999);
  assert.equal((await f.find('bob',{query})).scenes,6);
  assert.equal((await f.find('alice',{query})).scenes,6);
  f.tick(1);
  const data=await f.find('bob',{query,episodes:true});
  assert.equal(data.scenes,7);
  assert.equal(data.mode,'sources');
  assert.equal(data.items[0].id,'c02');
  assert.equal(data.items[0].jobTitle,'мой фильм');
  assert.equal(data.items[0].editable,false);
  assert.doesNotMatch(JSON.stringify([data,...f.calls]),/secret|крылья в небе|excluded/);
  assert.ok(f.calls.every(c=>c.candidates.every(row=>row.text==='')));
  await assert.rejects(f.find('bob',{like:{jobId:'project',id:'c01'}}),{status:404});
  f.revoke();
  assert.equal((await f.find('bob',{query})).scenes,6);
});

test('stale publications and hide events are rechecked after a pending search',async t=>{
  for(const action of ['revoke','hide','reissue']){
    const f=fixture(t);
    f.share();
    f.tick(1000);
    const original=f.client.search;
    f.client.search=async input=>{
      if(action==='hide')f.visibility.record('bob',{id:'one',sourceId:'1'},'c01','dislike');
      else f.revoke();
      if(action==='reissue'){f.share();f.tick(1000)}
      return original(input);
    };
    await assert.rejects(f.find('bob',{query}),{status:409});
  }
});

test('similar honors seen and hidden, explicit lookup may revisit seen items',async t=>{
  const f=fixture(t);
  f.seen.push('one:c01','three:c01');
  const like={jobId:'one',id:'c01'};
  const data=await f.find('bob',{like});
  assert.equal(data.mode,'similar');
  const sent=f.calls[0].candidates.map(c=>c.id);
  assert.ok(sent.includes('one:c01'));
  assert.ok(!sent.includes('three:c01'));
  assert.equal((await f.find('bob',{query})).scenes,6);
  f.visibility.record('bob',{id:'one',sourceId:'1'},'c01','dislike');
  await assert.rejects(f.find('bob',{like}),{status:404});
  assert.equal((await f.find('bob',{query})).scenes,2);
  assert.equal((await f.find('alice',{query})).scenes,6);
  f.tick(7*86400000);
  assert.equal((await f.find('bob',{query})).scenes,6);
});

test('invalid modes or scopes and invalid upstream replies cannot expand access',async t=>{
  const f=fixture(t);
  const like={jobId:'one',id:'c01'};
  for(const req of [null,{query:' '},{query:'??'},{query:[]},{query:'a'.repeat(241)},
      {query,like},{query,jobId:'../test'},{like,episodes:true},{like,jobId:'one'},
      {query,jobId:'one',episodes:true},{like:{...like,id:'other'}},{query,episodes:'no'}])
    await assert.rejects(f.find('bob',req),{status:400});
  assert.equal(f.calls.length,0);
  for(const ids of [['one:c02'],['two:c01'],['project:c01'],['three:c01','three:c02']]){
    f.client.search=async()=>({items:ids.map(id=>({id}))});
    await assert.rejects(f.find('bob',{like}),{status:409});
  }
});

function worker(t,timeout=1000){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),pid:3,
    kill(){this.killed=true}});
  const line=data=>child.stdout.write(JSON.stringify(data)+'\n');
  const encoder=createEncoder({folder:'fake',launch:()=>child,timeout});
  t.after(()=>encoder.stop());
  return {child,line,encoder};
}

test('one encoder serves concurrent requests in order and never puts text into argv',async t=>{
  const {child,line,encoder}=worker(t);
  assert.equal(encoder.status(),'cold');
  const tasks=[encoder.encode('a\nb'),encoder.encode(query)];
  assert.equal(encoder.status(),'starting');
  assert.equal(child.stdin.read().toString(),JSON.stringify('a\nb')+'\n'+JSON.stringify(query)+'\n');
  line({ready:true});
  const second=Buffer.alloc(512,7).toString('base64');
  line({vector:packed});
  line({vector:second});
  assert.deepEqual(await Promise.all(tasks),[packed,second]);
  assert.equal(encoder.status(),'ready');
  encoder.stop();
  assert.equal(encoder.status(),'off');
  await assert.rejects(encoder.encode(query),{status:503});
});

test('bound the queue and reject every outstanding response on corruption or timeout',async t=>{
  for(const kind of ['timeout','malformed','exit']){
    const {child,line,encoder}=worker(t,kind==='timeout'?20:1000);
    const tasks=Array.from({length:24},()=>assert.rejects(encoder.encode(query),{status:503}));
    await assert.rejects(encoder.encode(query),{status:429});
    if(kind==='malformed'){line({ready:true});line({vector:'bad'})}
    if(kind==='exit')child.emit('close',1);
    await Promise.all(tasks);
    assert.ok(child.killed);
    assert.equal(encoder.status(),'unavailable');
    await assert.rejects(encoder.encode(query),{status:503});
  }
  await assert.rejects(createEncoder().encode(query),{status:503});
  await assert.rejects(createEncoder({folder:'x',launch(){throw new Error('launch')}}).encode(query),{status:503});
});
