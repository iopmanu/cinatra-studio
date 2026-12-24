import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCinema} from './cinema.mjs';
import {indexReleases} from './official.mjs';
import {createVisibility} from './visibility.mjs';

const day=86400000, viewer='one', other='two';
const ids=result=>result.items.map(m=>m.id);
const invalid=status=>err=>err.status===status;
function fixture(t,n=7){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);
    CREATE TABLE events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT)`);
  const rows=Array.from({length:n},(_,i)=>({
    movieId:String(i+1),videoId:String(i+1).padStart(11,'0'),title:'Excerpt '+i,studio:'Studio'
  }));
  const titles=Object.fromEntries(rows.map(r=>[r.movieId,'Film '+r.movieId]));
  const releases=indexReleases(rows);
  const job={id:'example',status:'ready',title:'Local title',sourceId:'1',demo:true};
  let now=1700000000000;
  const clock=()=>now;
  const visibility=createVisibility(db,()=>new Map([[job.id,job]]),{clock,publicTitles:titles});
  const discovery={async directory(owner,eligible,limit){
    return {items:eligible.slice(0,limit).map(id=>({id,title:'Unknown',genres:[],channels:['history']})),
      total:eligible.length,signals:[{origin:'manual',id:'1',weight:1},{origin:'watch',id:'2',weight:.7}]};
  }};
  const open=()=>createCinema(db,{clock,releases,titles,visibility,discovery});
  const service=open();
  const read=(owner=viewer,cursor,limit=3,issue=true)=>service.page(owner,
    new URLSearchParams({limit,...(cursor?{cursor}:{})}),issue);
  return {read,service,visibility,discovery,db,job,open,tick:ms=>now+=ms};
}

test('cinema counts only confirmed cards, per profile, for 24 hours from first confirmation', async t=>{
  const {read,service,tick,open,db}=fixture(t);
  const first=await read();
  assert.deepEqual(ids(first),['1','2','3']);
  assert.equal(first.items[0].vote,1);
  assert.equal(first.items[1].vote,0);
  assert.equal(first.items[1].personalized,true);
  assert.equal(first.items[0].title,'Film 1');
  assert.equal(first.page.total,7);
  assert.equal((await read(viewer,null,2,false)).items[0].display,undefined);
  assert.deepEqual(ids(await read()),ids(first));
  const token=first.items[0].display;
  assert.throws(()=>service.show(other,token),invalid(410));
  assert.throws(()=>service.show(viewer,'1'),invalid(400));
  tick(45000);
  service.show(viewer,token);
  tick(12000);
  open().show(viewer,token); // persisted and idempotent across restarts
  assert.deepEqual(ids(await read()),['2','3','4']);
  assert.deepEqual(ids(await read(other)),ids(first));
  assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0);
  tick(day-12001);
  assert.equal((await read()).page.total,6);
  tick(1);
  assert.deepEqual(ids(await read()),ids(first));
  service.expire();
  assert.throws(()=>service.show(viewer,token),invalid(410));
});

test('the cursor follows the live order, filtering hidden films on later pages and on reload',async t=>{
  const {read,visibility,service,discovery,job,tick}=fixture(t);
  const first=await read();
  service.show(viewer,first.items[2].display);
  visibility.record(viewer,job,'c01','dislike','a'.repeat(32));
  visibility.hideTitle(viewer,'4','b'.repeat(32));
  const order=discovery.directory;
  discovery.directory=(owner,ids,limit)=>order(owner,ids.reverse(),limit);
  const last=await read(viewer,first.page.nextCursor);
  assert.deepEqual(ids(last),['7','6','5']);
  assert.equal(last.page.total,5);
  assert.equal(last.page.nextCursor,null);
  assert.deepEqual(last.hiddenFilms.map(f=>f.title),['Film 4','Local title']);
  await assert.rejects(read(other,first.page.nextCursor),invalid(410));
  assert.deepEqual(ids(await read(viewer,null,7)),['7','6','5','2']);
  assert.equal((await read(other)).page.total,7);
  tick(7*day);
  assert.equal((await read()).page.total,7);
  // A fresh hide must work even during the interval before expiry housekeeping.
  visibility.hideTitle(viewer,'4','c'.repeat(32));
  assert.equal((await read()).page.total,6);
  assert.throws(()=>visibility.hideTitle(viewer,'8','d'.repeat(32)),invalid(400));
});

test('a late retry cannot reverse an undo, stale confirmations cannot re-hide the restored film',async t=>{
  const {read,service,visibility,job,db}=fixture(t);
  const token=(await read()).items[0].display;
  service.show(viewer,token);
  visibility.record(viewer,job,'c01','dislike','1'.repeat(32));
  const key='movie:1', request='2'.repeat(32);
  assert.equal(visibility.hideTitle(viewer,'1',request),true);
  assert.equal(visibility.restore(viewer,key),true);
  const replacement=service.restore(viewer,key,true);
  assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0);
  assert.equal(visibility.hideTitle(viewer,'1',request),false);
  assert.throws(()=>service.show(viewer,token),invalid(410));
  assert.deepEqual(ids(await read()),['1','2','3']);
  service.show(viewer,replacement);
  assert.deepEqual(ids(await read()),['2','3','4']);
  service.reset(viewer);
  assert.deepEqual(ids(await read()),['1','2','3']);
});

test('stale cards expire and an intervening hide cannot leak a film during ranking',async t=>{
  const {read,service,visibility,discovery,tick}=fixture(t);
  const first=await read();
  tick(3600000);
  assert.throws(()=>service.show(viewer,first.items[0].display),invalid(410));
  const order=discovery.directory;
  discovery.directory=async(...args)=>{
    const list=await order(...args);
    visibility.hideTitle(viewer,'2','a'.repeat(32));
    return list;
  };
  await assert.rejects(read(),invalid(409));
  assert.deepEqual(ids(await read()),['1','3','4']);
});

test('unused tokens remain bounded without evicting acknowledged cards',async t=>{
  const {read,service,db}=fixture(t,61);
  const first=await read();
  service.show(viewer,first.items[0].display);
  for(let i=0;i<11;i++)await read(viewer,null,48);
  assert.equal(db.prepare('SELECT count(*) n FROM cinema_receipts').get().n,513);
  assert.throws(()=>service.show(viewer,first.items[1].display),invalid(410));
  assert.deepEqual(ids(await read()),['2','3','4']);
});

test('coverage separates catalogue, linked titles, hides, recent impressions and cursor depth', async t=>{
  const {read,service,visibility,discovery,tick}=fixture(t);
  const rank=discovery.directory;
  discovery.directory=async(...args)=>({...await rank(...args),retrieval:{catalogSize:87989}});
  const first=await read();
  assert.deepEqual(first.scope,{catalog:87989,films:7,scenes:7,hidden:0,seen:0});
  service.show(viewer,first.items[0].display);
  service.show(viewer,first.items[1].display);
  const second=await read(viewer,first.page.nextCursor);
  assert.equal(second.scope.seen,0);
  assert.equal(second.page.total,7);
  visibility.hideTitle(viewer,first.items[1].id,'e'.repeat(32));
  const refreshed=await read();
  assert.deepEqual(refreshed.scope,{catalog:87989,films:7,scenes:7,hidden:1,seen:1});
  assert.equal(refreshed.page.total,5);
  tick(day);
  const later=await read();
  assert.equal(later.scope.seen,0);
  assert.equal(later.page.total,6);
  tick(6*day);
  assert.equal((await read()).scope.hidden,0);
});
