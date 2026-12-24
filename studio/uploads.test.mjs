import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,statSync,rmSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createUploads, MAX_UPLOAD_BYTES,sourceSignature} from './uploads.mjs';

function fixture(t, overrides={}) {
  const storage=mkdtempSync(join(tmpdir(),'cinatra-transfer-'));
  t.after(()=>rmSync(storage,{recursive:true,force:true}));
  const registered=new Map();
  let now=0;
  const api=createUploads({
    storage,partBytes:4,metadata:async()=>({id:randomUUID()}),readBody:async req=>req.data,
    checkCapacity:()=>{},clock:()=>now,disk:()=>2**32,
    hasJob:(owner,id)=>registered.get(id)===owner,
    accept(owner,{id}){
      assert.ok(!registered.has(id));
      renameSync(join(storage,'.incoming-'+id),join(storage,id));
      registered.set(id,owner);
    },
    ...overrides
  });
  return {...api,storage,registered,advance:ms=>{now+=ms}};
}
const part=(data='ABCD',range='bytes 0-3/6')=>({
  data:Buffer.from(data),headers:{'content-type':'application/octet-stream','content-range':range}
});
const error=status=>e=>e.status===status;

test('lost responses replay only identical bytes and never duplicate a completed job',async t=>{
  const f=fixture(t),{id}=await f.begin('a',{size:6});
  assert.equal(statSync(join(f.storage,'.incoming-'+id)).mode&0o777,0o600);
  assert.throws(()=>f.finish('a',id),error(409));
  assert.equal((await f.put('a',id,part())).offset,4);
  assert.equal((await f.put('a',id,part())).offset,4);
  await assert.rejects(f.put('a',id,part('0000')),error(409));
  const last=part('EF','bytes 4-5/6');
  assert.equal((await f.put('a',id,last)).offset,6);
  assert.equal((await f.put('a',id,last)).offset,6);
  await assert.rejects(f.put('a',id,part()),error(409));
  assert.deepEqual(f.finish('a',id),{id});
  assert.deepEqual(f.finish('a',id),{id});
  assert.equal(readFileSync(join(f.storage,id),'utf8'),'ABCDEF');
  assert.equal(f.registered.size,1);
  assert.throws(()=>f.finish('b',id),error(404));
  assert.throws(()=>f.cancel('a',id),error(404));
});

test('malformed sizes, ranges, partial writes and different owners cannot affect a transfer',async t=>{
  const f=fixture(t);
  for(const size of [0,-1,42.5,NaN,null,'100']){
    await assert.rejects(f.begin('a',{size}),error(400));
  }
  await assert.rejects(f.begin('a',{size:MAX_UPLOAD_BYTES+1}),error(413));
  const {id}=await f.begin('a',{size:6});
  assert.throws(()=>f.finish('a','../original'),error(400));
  assert.throws(()=>f.cancel('b',id),error(404));
  assert.throws(()=>f.finish('b',id),error(404));
  await assert.rejects(f.put('b',id,part()),error(404));
  await assert.rejects(f.put('a',id,{headers:{}}),error(415));
  await assert.rejects(f.put('a',id,part('ABCD','bytes 0-3/7')),error(400));
  await assert.rejects(f.put('a',id,part('ABCD','not a range')),error(400));
  await assert.rejects(f.put('a',id,part('EF','bytes 4-5/6')),error(409));
  await assert.rejects(f.put('a',id,part('ABC','bytes 0-2/6')),error(409));
  await assert.rejects(f.put('a',id,part('ABC')),error(400));
  assert.equal((await f.put('a',id,part())).offset,4);
  f.cancel('a',id);
  assert.deepEqual(readdirSync(f.storage),[]);
});

test('concurrent writes are rejected and a mid-write cancellation releases disk',async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const f=fixture(t,{readBody:()=>promise}),{id}=await f.begin('a',{size:6});
  const first=f.put('a',id,part());
  await assert.rejects(f.put('a',id,part()),error(409));
  assert.throws(()=>f.finish('a',id),error(409));
  f.cancel('a',id);
  resolve(part().data);
  await assert.rejects(first,error(410));
  assert.deepEqual(readdirSync(f.storage),[]);
});

test('reservations account for other transfers, recheck capacity at commit and recover from expiry',async t=>{
  let busy=false;
  const f=fixture(t,{disk:()=>192*1024**2+11,checkCapacity(){
    if(busy)throw Object.assign(new Error('queue full'),{status:429});
  }});
  const {id}=await f.begin('a',{size:6});
  await assert.rejects(f.begin('b',{size:6}),error(507));
  f.advance(20*60*1000);
  await assert.rejects(f.put('a',id,part()),error(410));
  const single=await f.begin('b',{size:4});
  await f.put('b',single.id,part('ABCD','bytes 0-3/4'));
  busy=true;
  assert.throws(()=>f.finish('b',single.id),error(429));
  busy=false;
  f.finish('b',single.id);
  assert.equal(readFileSync(join(f.storage,single.id),'utf8'),'ABCD');
});

test('parallel metadata checks cannot exceed owner and global limits',async t=>{
  const f=fixture(t);
  const starts=await Promise.allSettled(['a','a','a','b','c','d'].map(owner=>f.begin(owner,{size:6})));
  assert.deepEqual(starts.map(s=>s.reason?.status||200),[200,200,429,200,200,429]);
  f.advance(20*60*1000);
  f.expire();
  assert.deepEqual(readdirSync(f.storage),[]);
});

test('source matching covers every original byte once despite lost part and commit replies',async t=>{
  let stored;
  const f=fixture(t,{accept(owner,meta){stored=meta},hasJob:(owner,id)=>stored?.id===id});
  const {id}=await f.begin('owner',{size:6});
  for(const chunk of [part(),part(),part('EF','bytes 4-5/6'),part('EF','bytes 4-5/6')]){
    const response=await f.put('owner',id,chunk);
    assert.equal(response.sourceCheck,undefined);
  }
  assert.deepEqual(f.finish('owner',id),{id});
  assert.deepEqual(f.finish('owner',id),{id});
  const digest=b=>createHash('sha256').update(b).digest();
  const expected=digest(Buffer.concat([digest('ABCD'),digest('EF')])).toString('hex');
  assert.deepEqual(stored.sourceCheck,{size:6,partBytes:4,checksum:expected});
  const bytes=Buffer.alloc(4*1024**2+2,42);
  const record=sourceSignature(bytes);
  assert.equal(record.size,bytes.length);
  assert.equal(record.partBytes,4*1024**2);
  assert.equal(record.checksum,digest(Buffer.concat([digest(bytes.subarray(0,-2)),digest(bytes.subarray(-2))])).toString('hex'));
  bytes[42]^=1;
  assert.notEqual(sourceSignature(bytes).checksum,record.checksum);
});
