import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCinema} from './cinema.mjs';
import {indexReleases} from './official.mjs';
import {createVisibility} from './visibility.mjs';

const day=86400000, viewer='one', other='two';
const ids=result=>result.items.map(m=>m.id);
const invalid=status=>err=>err.status===status;
function fixture(t,n=7,manual=()=>[],client){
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
  const discovery={async directory(owner,eligible,limit,{since,until}={}){
    eligible=eligible.filter(id=>(since==null||2016+Number(id)>=since)&&(until==null||2016+Number(id)<=until));
    return {items:eligible.slice(0,limit).map(id=>({id,title:'Unknown',genres:[],channels:['history']})),
      total:eligible.length,signals:[{origin:'manual',id:'1',weight:1},{origin:'watch',id:'2',weight:.7}]};
  }};
  const open=()=>createCinema(db,{clock,releases,titles,visibility,discovery,client,manual});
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

function activityFixture(t) {
  const {db,visibility,discovery,tick}=fixture(t);
  const releases=indexReleases(['1','2','3','4'].flatMap(movieId=>['a','b','c'].map(x=>
    ({movieId,videoId:movieId.padStart(10,'0')+x,studio:'Example',title:'Scene '+x}))));
  releases.order=async ids=>new Map(ids.map(id=>[id,releases.get(id)
    .map((row,i)=>({...row,plainRank:i+1})).reverse()]));
  let time=1700000000000;
  const open=()=>createCinema(db,{releases,titles:{},visibility,discovery,clock:()=>time});
  const service=open();
  const page=(owner=viewer,query='')=>service.page(owner,new URLSearchParams('limit=2'+query));
  return {db,service,open,page,advance(ms){time+=ms;tick(ms)}};
}

test('cinema actions require the exact issued video, card and profile, with no partial confirmations',async t=>{
  const {service,page,db}=activityFixture(t);
  const {items}=await page();
  const {display}=items[0];
  const event={display,type:'select',videoId:items[0].scenes[1].videoId};
  assert.equal(service.summary(viewer).cinema.cards,0);
  for(const patch of [{display:null},{type:'play'},{videoId:items[1].scenes[0].videoId},
    {videoId:null},{type:'details'},{original:1}]){
    assert.throws(()=>service.record(viewer,{...event,...patch}),invalid(400));
  }
  assert.throws(()=>service.record(other,event),invalid(410));
  assert.equal(service.summary(viewer).cinema.cards,0);
  service.record(viewer,event);
  service.record(viewer,event);
  assert.equal(service.summary(viewer).cinema.selected,1);
  assert.equal(service.summary(viewer).cinema.cards,1);
  assert.equal(service.summary(viewer).cinema.opened,0);
  assert.equal(service.summary(other).cinema.cards,0);
  assert.equal(db.prepare('SELECT count(*) n FROM events').get().n,0);
  assert.deepEqual(ids(await page()),['2','3']);
});

test('one first outbound click per card and order, preserved through restarts, expired from first display',async t=>{
  const {service,page,advance,open,db}=activityFixture(t);
  const {items:[one,two]}=await page();
  function click(card,position,original=false,backend=service){
    backend.record(viewer,{display:card.display,type:'open',videoId:card.scenes[position].videoId,original});
  }
  service.show(viewer,one.display);
  advance(1000);
  click(one,0);
  click(one,1,true,open());
  click(two,2,true);
  click(two,0);
  assert.deepEqual(open().summary(viewer).cinema,{cards:2,multiple:2,selected:0,details:0,opened:2,
    reordered:2,personalOpens:1,personalFirst:1,originalOpens:1});
  advance(3600000);
  assert.throws(()=>click(two,1),invalid(410));
  advance(day-3601000);
  assert.equal(service.summary(viewer).cinema.cards,1);
  advance(1000);
  assert.equal(service.summary(viewer).cinema.cards,0);
  service.expire();
  assert.equal(db.prepare('SELECT count(*) n FROM cinema_activity').get().n,0);
});

test('restoring a changed order reissues the matching projection without keeping old actions',async t=>{
  const {page,service}=activityFixture(t);
  const {items:[card]}=await page();
  const event={display:card.display,type:'open',videoId:card.scenes[0].videoId};
  service.record(viewer,event);
  const reissued=service.restore(viewer,'movie:'+card.id,true,card.display);
  assert.throws(()=>service.record(viewer,event),invalid(410));
  assert.equal(service.summary(viewer).cinema.cards,0);
  service.record(viewer,{...event,display:reissued});
  assert.equal(service.summary(viewer).cinema.personalFirst,1);
  service.reset(viewer);
  assert.equal(service.summary(viewer).cinema.cards,0);
  assert.throws(()=>service.record(viewer,{...event,display:reissued}),invalid(410));
});

test('inline suggestions have separate metrics and cursors but suppress the same movie',async t=>{
  const {service,page}=activityFixture(t);
  const {items:[card],page:meta,scope}=await page(viewer,'&surface=feed');
  assert.equal(card.id,'2'); // the first film is available in local playback
  assert.equal(meta.total,3);
  assert.equal(scope.local,1);
  assert.equal(scope.hidden,0);
  await assert.rejects(page(viewer,'&surface=something'),invalid(400));
  await assert.rejects(page(viewer,'&surface=feed&surface=feed'),invalid(400));
  await assert.rejects(page(viewer,'&cursor='+meta.nextCursor),invalid(410));
  const event={display:card.display,type:'details'};
  assert.throws(()=>service.record(viewer,{...event,type:'open',videoId:card.scenes[0].videoId}),invalid(400));
  service.record(viewer,event);
  service.record(viewer,event);
  const {feed,cinema}=service.summary(viewer);
  assert.equal(cinema.cards,0);
  assert.equal(feed.cards,1);
  assert.equal(feed.details,1);
  assert.equal(feed.opened,0);
  assert.deepEqual(ids(await page()),['1','3']);
  assert.deepEqual(ids(await page(viewer,'&surface=feed&cursor='+meta.nextCursor)),['4']);
});

test('older receipts remain usable for impressions without invented choices after a migration',async t=>{
  const {db,service,read,open}=fixture(t);
  const first=(await read()).items[0];
  db.exec('DROP TRIGGER cinema_cleanup; DROP TABLE cinema_activity;');
  const restored=open();
  restored.show(viewer,first.display);
  assert.equal(restored.summary(viewer).cinema.cards,0);
  assert.throws(()=>restored.record(viewer,{display:first.display,type:'details'}),invalid(410));
  assert.deepEqual(ids(await read()),['2','3','4']);
  service.reset(viewer);
  assert.equal(db.prepare('SELECT count(*) n FROM cinema_activity').get().n,0);
});

test('unrated shelf excludes explicit ratings before scoring and isolates cursors and counts',async t=>{
  const marks=[{id:'1',weight:1},{id:'6',weight:1},{id:'100',weight:1}];
  const {read,service,visibility}=fixture(t,7,owner=>owner===viewer?marks:[]);
  const page=(owner=viewer,cursor=null)=>service.page(owner,
    new URLSearchParams({unrated:'1',limit:2,...(cursor?{cursor}:{})}));
  const ordinary=await read();
  const r=await page();
  assert.deepEqual(ids(r),['2','3']);
  assert.equal(r.page.total,5);
  assert.equal(r.scope.rated,2);
  assert.equal(ordinary.scope.rated,undefined);
  assert.deepEqual(ids(await page(other)),['1','2']);
  await assert.rejects(()=>page(viewer,ordinary.page.nextCursor),invalid(410));
  await assert.rejects(()=>read(viewer,r.page.nextCursor),invalid(410));
  // Already delivered cards are counted once. An open card can still be liked.
  marks.push({id:'2',weight:1});
  service.show(viewer,r.items[0].display);
  const next=await page(viewer,r.page.nextCursor);
  assert.deepEqual(ids(next),['4','5']);
  assert.equal(next.page.total,5);
  assert.equal(next.scope.rated,2);
  assert.equal(next.scope.seen,0);
  const last=await page(viewer,next.page.nextCursor);
  assert.deepEqual(ids(last),['7']);
  assert.equal(last.page.nextCursor,null);
  visibility.hideTitle(viewer,'6','c'.repeat(32));
  const fresh=await page();
  assert.equal(fresh.scope.rated,2);
  assert.equal(fresh.scope.hidden,1);
  assert.equal(fresh.scope.seen,0);
  assert.equal(fresh.page.total,4);
  assert.deepEqual(ids(fresh),['3','4']);
  // Removing the rating keeps the ordinary impression TTL.
  marks.pop();
  const shown=await page();
  assert.equal(shown.scope.seen,1);
  assert.equal(shown.scope.rated,1);
  assert.equal(shown.page.total,4);
  for(const suffix of ['unrated=2','unrated=1&unrated=1','unrated=1&surface=feed','unrated=']){
    await assert.rejects(service.page(viewer,new URLSearchParams('limit=1&'+suffix)),invalid(400));
  }
});

test('an in-flight unrated request never issues a card for a concurrently rated film',async t=>{
  const votes=[];
  const {service,discovery,db}=fixture(t,4,()=>votes);
  const old=discovery.directory;
  discovery.directory=async(...args)=>{
    const result=await old(...args);
    votes.push({id:'1',weight:1});
    return result;
  };
  await assert.rejects(service.page(viewer,new URLSearchParams('limit=1&unrated=1')),invalid(409));
  assert.equal(db.prepare('SELECT count(*) AS n FROM cinema_receipts').get().n,0);
});

test('related releases obey exposure and title vetoes without recording a vote or impression',async t=>{
  const calls=[];
  const client={
    source:async id=>id==='99'?null:{id,genres:['Action']},
    async movies(opts){
      calls.push(opts);
      return {items:opts.eligibleIds.map(id=>({id,title:'Title '+id,genres:['Action'],
        reasonMovieId:'8',reason:'From a temporary reference',channels:['history']}))};
    }
  };
  const {service,read,tick,visibility,db}=fixture(t,7,()=>[],client);
  const page=await read();
  service.show(viewer,page.items[0].display);
  visibility.hideTitle(viewer,'2','c'.repeat(32));
  const before=Number(db.prepare('SELECT total_changes() AS n').get().n);
  const result=await service.alternatives(viewer,'8');
  assert.deepEqual(ids(result),['3','4','5']);
  assert(result.items.every(m=>m.officialCount===1&&m.officialPreview&&!m.reason&&!m.channels&&!m.display));
  assert.deepEqual(calls[0],{eligibleIds:['3','4','5','6','7'],signals:[{id:'8',weight:1}],blockedIds:['8'],limit:10});
  assert.deepEqual(ids(await service.alternatives(other,'8')),['1','2','3']);
  assert.deepEqual(ids(await service.alternatives(viewer,'2')),[]);
  await assert.rejects(service.alternatives(viewer,'99'),invalid(404));
  assert.equal(calls.length,2);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get().n),before);
  tick(day);
  assert.deepEqual(ids(await service.alternatives(viewer,'8')),['1','3','4']);
  tick(6*day);
  assert.deepEqual(ids(await service.alternatives(viewer,'8')),['1','2','3']);
});

test('a veto during retrieval wins, unrelated fallback items are dropped and the reference is excluded',async t=>{
  const client={
    source:async id=>({id,genres:['Drama','IMAX']}),
    async movies({eligibleIds}){
      assert.deepEqual(eligibleIds,['1','2','3','4']);
      visibility.hideTitle(viewer,'1','4'.repeat(32));
      return {items:[
        {id:'1',genres:['Drama']},{id:'2',genres:['IMAX','Action']},
        {id:'3',genres:['Drama']},{id:'4',genres:['Comedy'],reasonMovieId:'5'}
      ]};
    }
  };
  const {service,visibility}=fixture(t,5,()=>[],client);
  assert.deepEqual(ids(await service.alternatives(viewer,'5')),['3','4']);
});

test('an empty release shelf needs no ranker call',async t=>{
  const client={source:async id=>({id,genres:[]}),movies:()=>assert.fail('empty shelf')};
  const {service}=fixture(t,1,()=>[],client);
  assert.deepEqual(await service.alternatives(viewer,'1'),{items:[]});
});

test('release dates restrict the ranked shelf before pagination and scope the cursor',async t=>{
  const {service,visibility}=fixture(t,7,()=>[{id:'5',weight:1}]);
  const read=(suffix,cursor)=>service.page(viewer,new URLSearchParams('limit=2&'+suffix+(cursor?'&cursor='+cursor:'')));
  const window='since=2020&until=2022';
  const first=await read(window);
  assert.deepEqual(ids(first),['4','5']);
  assert.deepEqual(first.scope.period,{since:2020,until:2022,excluded:4});
  assert.equal(first.page.total,3);
  const token=first.page.nextCursor;
  assert.ok(token);
  for(const suffix of ['','since=2020','until=2022',window+'&unrated=1','since=2019&until=2022'])
    await assert.rejects(read(suffix,token),invalid(410));
  const last=await read(window,token);
  assert.deepEqual(ids(last),['6']);
  assert.equal(last.page.total,3);
  assert.equal(last.page.nextCursor,null);
  visibility.hideTitle(viewer,'4','b'.repeat(32));
  assert.deepEqual(ids(await read(window+'&unrated=1')),['6']);
  assert.deepEqual(ids(await read('until=2018')),['1','2']);
  assert.deepEqual(ids(await read('since=2024')),[]);
  for(const suffix of ['since=2020&surface=feed','since=200','since=2000&since=2000','until=','until=1998&since=2011'])
    await assert.rejects(read(suffix),invalid(400));
});

test('a sparse card offers a separate decade shelf without a false similarity or a receipt',async t=>{
  const client={
    source:async id=>({id,year:2018,genres:[]}),
    movies:async args=>({items:args.eligibleIds.map(id=>({id,genres:['Drama']}))})
  };
  const {service,discovery,visibility,read,db}=fixture(t,9,()=>[],client);
  const page=await read();
  service.show(viewer,page.items[0].display);
  const prior=discovery.directory;
  let calls=0;
  discovery.directory=async(owner,eligible,limit,period,reference)=>{
    assert.equal(owner,viewer);
    assert.equal(reference,'8');
    assert.deepEqual(period,calls<2?{since:2010,until:2019}:{since:1000});
    assert.ok(!eligible.includes('1')&&!eligible.includes('8'));
    const result=await prior(owner,eligible,limit,period);
    if(!calls++)visibility.hideTitle(viewer,'2','e'.repeat(32));
    return {...result,items:result.items.map(m=>({...m,year:2016+Number(m.id)}))
      .concat([{id:'1',year:2017},{id:'5',year:2021},{id:'8',year:2018}])};
  };
  const receipts=()=>db.prepare('SELECT count(*) AS n FROM cinema_receipts').get().n;
  const before=receipts();
  const {items,period}=await service.alternatives(viewer,'8');
  assert.deepEqual(items,[]);
  assert.deepEqual(ids(period),['3']);
  assert.deepEqual([period.since,period.until],[2010,2019]);
  const [film]=period.items;
  assert.ok(film.officialCount===1&&!film.display&&!film.reason&&!film.channels);
  assert.equal(receipts(),before);
  visibility.hideTitle(viewer,'3','d'.repeat(32));
  const otherYears=await service.alternatives(viewer,'8');
  assert.equal(otherYears.period,undefined);
  assert.deepEqual(otherYears.items,[]);
  assert.deepEqual(otherYears.other.map(m=>m.id),['4','5','6']);
  assert.equal(receipts(),before);
  visibility.hideTitle(viewer,'8','f'.repeat(32));
  assert.deepEqual(await service.alternatives(viewer,'8'),{items:[]});
  assert.equal(calls,3);
});

test('undated sources use a clearly separate shelf and a concurrent veto still wins',async t=>{
  const client={
    source:async id=>({id,year:null,genres:[]}),
    movies:async()=>({items:[]})
  };
  const {service,visibility,discovery,db}=fixture(t,6,()=>[],client);
  discovery.directory=async(owner,eligible,limit,range,reference)=>{
    assert.equal(reference,'6');
    assert.deepEqual(range,{since:1000});
    assert(!eligible.includes('6'));
    visibility.hideTitle(viewer,'3','b'.repeat(32));
    return {items:eligible.map(id=>({id,year:id==='2'?null:1982,genres:['Drama'],reasonMovieId:'6'}))};
  };
  const result=await service.alternatives(viewer,'6');
  assert.deepEqual(result.items,[]);
  assert.equal(result.period,undefined);
  assert.deepEqual(result.other.map(m=>m.id),['1','4','5']);
  assert.ok(result.other.every(m=>!m.reasonMovieId&&!m.reason&&!m.channels&&!m.display));
  assert.equal(db.prepare('SELECT count(*) AS n FROM cinema_receipts').get().n,0);
});

test('a quick poster visit suppresses only the visible film across refresh and restart',async t=>{
  const {service,read,tick,open,db}=fixture(t,7);
  const first=await read();
  const {display}=first.items[0];
  assert.throws(()=>service.visible(other,display),invalid(410));
  assert.throws(()=>service.visible(viewer,'malformed'),invalid(400));
  service.visible(viewer,display);
  assert.deepEqual(ids(await read()),['2','3','4']);
  assert.deepEqual(ids(await read(other)),['1','2','3']);
  assert.equal(service.summary(viewer).cinema.cards,0);
  const later=await read(viewer,first.page.nextCursor);
  assert.deepEqual(ids(later),['4','5','6']);
  assert.equal(later.page.total,7);
  assert.equal(later.scope.seen,0);
  tick(1_000);
  const reopened=open();
  reopened.visible(viewer,display);
  tick(3_600_000);
  reopened.expire();
  assert.equal(reopened.summary(viewer).cinema.cards,0);
  assert.throws(()=>reopened.visible(viewer,display),invalid(410));
  assert.equal((await read()).scope.seen,1);
  tick(day-3_601_001);
  assert.equal((await read()).scope.seen,1);
  tick(1);
  reopened.expire();
  assert.equal((await read()).scope.seen,0);
  assert.equal(db.prepare('SELECT count(*) n FROM cinema_activity WHERE token=?').get(display).n,0);
});

test('qualified and rapid acknowledgements arrive in either order without prolonging the first visit',async t=>{
  const {service,read,tick}=fixture(t,7);
  const [a,b,c]=(await read()).items.map(m=>m.display);
  service.visible(viewer,a);
  service.show(viewer,b);
  service.visible(viewer,c);
  tick(1100);
  service.show(viewer,a);
  service.visible(viewer,b);
  service.visible(viewer,c);
  assert.equal(service.summary(viewer).cinema.cards,2);
  assert.equal((await read()).scope.seen,3);
  tick(day-1100);
  service.expire();
  assert.equal((await read()).scope.seen,0);
  assert.equal(service.summary(viewer).cinema.cards,1);
  tick(1100);
  service.expire();
  assert.equal(service.summary(viewer).cinema.cards,0);
});

test('opening a pre-visibility database preserves qualified impressions and supports old receipts',async t=>{
  const {db,open,read,tick}=fixture(t,7);
  const [x,y]=(await read()).items;
  db.prepare('UPDATE cinema_receipts SET shown=issued WHERE token=?').run(x.display);
  db.exec('DROP INDEX cinema_visible;ALTER TABLE cinema_receipts DROP COLUMN visibleAt');
  const migrated=open();
  assert.equal(migrated.summary(viewer).cinema.cards,1);
  assert.equal((await read()).scope.seen,1);
  tick(2000);
  migrated.visible(viewer,x.display);
  migrated.visible(viewer,y.display);
  assert.equal(open().summary(viewer).cinema.cards,1);
  tick(day-2000);
  assert.equal((await read()).scope.seen,1);
  assert.equal(migrated.summary(viewer).cinema.cards,0);
  tick(2000);
  assert.equal((await read()).scope.seen,0);
});

test('undo invalidates a delayed quick receipt and reissues an independent delivery',async t=>{
  const {service,visibility,read}=fixture(t,7);
  const movie=(await read()).items[0];
  service.visible(viewer,movie.display);
  visibility.hideTitle(viewer,movie.id,'e'.repeat(32));
  const key='movie:'+movie.id;
  assert.equal(visibility.restore(viewer,key),true);
  const next=service.restore(viewer,key,true,movie.display);
  assert.throws(()=>service.visible(viewer,movie.display),invalid(410));
  assert.throws(()=>service.show(viewer,movie.display),invalid(410));
  assert.equal((await read()).scope.seen,0);
  service.visible(viewer,next);
  assert.equal((await read()).scope.seen,1);
  assert.equal(service.summary(viewer).cinema.cards,0);
  service.reset(viewer);
  assert.throws(()=>service.visible(viewer,next),invalid(410));
});
