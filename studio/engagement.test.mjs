import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createEngagement} from './engagement.mjs';
import {createMeter} from './feed/engagement.js';

const empty={impressions:0,starts:0,completed:0,completionRate:null};
const unclassified={exploration:empty,other:empty};

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now=1700000000000;
  const job={id:'film',status:'ready',allowed:['c01']};
  const views=createEngagement(db,{viewerJob:()=>job,clock:()=>now,
    load:()=>({clips:[{id:'c01',start:1,end:11}]})});
  function issue(owner='me',clipId='c01',exploration){
    const clip={jobId:'film',id:clipId,exploration};
    views.issue(owner,[clip]);
    return {display:clip.display,visibleMs:1200,activeMs:0,coveredMs:0,departed:false};
  }
  return {job,views,issue,tick:ms=>{now+=ms;}};
}

test('issued cards count only after a visible report and repeated updates are idempotent',t=>{
  const {views,issue,tick}=fixture(t);
  const row=issue();
  assert.equal(views.summary('me').impressions,0);
  assert.throws(()=>views.report('me',row),{status:400});
  tick(1200);
  views.report('me',row);
  views.report('me',row);
  assert.deepEqual({...views.summary('me')},{impressions:1,starts:0,qualified:0,completed:0,
    skipped:0,activeMs:0,interacted:0,meanCoverage:null,segments:unclassified});
  assert.throws(()=>views.report('other',row),{status:410});
  assert.equal(views.summary('other').impressions,0);
  views.report('me',{...row,coveredMs:650,activeMs:650,departed:true});
  assert.equal(views.summary('me').skipped,1);
  tick(10000);
  views.report('me',{...row,visibleMs:11000,coveredMs:9000,activeMs:9500});
  views.report('me',row);
  assert.deepEqual({...views.summary('me')},{impressions:1,starts:1,qualified:1,completed:1,
    skipped:0,activeMs:9500,interacted:0,meanCoverage:.9,segments:unclassified});
  const [signal]=views.history('me');
  assert.equal(signal.activeMs,9500);
  assert.equal(signal.watchFraction,.9);
  assert.equal(signal.completed,true);
  assert.equal(signal.skipped,false);
  assert.equal('owner' in signal || 'display' in signal,false);
});

test('segment is fixed at issue time, completion uses starts and no starts means no rate',t=>{
  const {views,issue,tick}=fixture(t);
  const first=issue('me','c01',true),second=issue('me','c01',true),other=issue('me','c01',false);
  const unknown=issue('me','c01','false'),stranger=issue('another','c01',true);
  tick(10000);
  const full={visibleMs:10000,activeMs:9000,coveredMs:9000};
  views.report('me',{...first,...full,exploration:false});
  views.report('me',{...first,exploration:false});
  views.report('me',second);
  views.report('me',{...other,exploration:true});
  views.report('me',{...unknown,...full,exploration:true});
  views.report('another',{...stranger,...full});
  assert.equal(views.summary('me').impressions,4);
  assert.deepEqual(views.summary('me').segments,{
    exploration:{impressions:2,starts:1,completed:1,completionRate:1},
    other:{...empty,impressions:1}
  });
  views.report('me',{...second,activeMs:300,coveredMs:300});
  views.report('me',{...other,activeMs:300,coveredMs:300});
  assert.deepEqual(views.summary('me').segments,{
    exploration:{impressions:2,starts:2,completed:1,completionRate:.5},
    other:{impressions:1,starts:1,completed:0,completionRate:0}
  });
  views.reset('me');
  assert.deepEqual(views.summary('me').segments,unclassified);
  assert.equal(views.summary('another').segments.exploration.completionRate,1);
  tick(7*86400000);
  assert.deepEqual(views.summary('another').segments,unclassified);
});

test('upgrading the old database twice keeps the prior totals without inventing a segment',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE feed_views(
    owner TEXT,display TEXT,jobId TEXT,clipId TEXT,at INTEGER,durationMs INTEGER,activeMs INTEGER,
    coveredMs INTEGER,departed INTEGER,interacted INTEGER,PRIMARY KEY(owner,display));
    INSERT INTO feed_views VALUES('me','old','film','c01',100,10000,9500,9500,0,1)`);
  let now=1000;
  const opts={clock:()=>now,viewerJob:()=>({status:'ready'}),load:()=>({clips:[{id:'c01',start:1,end:11}]})};
  createEngagement(db,opts);
  const views=createEngagement(db,opts);
  assert.equal(views.summary('me').completed,1);
  assert.equal(views.summary('me').interacted,1);
  assert.deepEqual(views.summary('me').segments,unclassified);
  const clip={jobId:'film',id:'c01',exploration:false};
  views.issue('me',[clip]);
  now+=1500;
  views.report('me',{display:clip.display,visibleMs:1300,activeMs:0,coveredMs:0,departed:false});
  assert.equal(views.summary('me').impressions,2);
  assert.deepEqual(views.summary('me').segments.other,{...empty,impressions:1});
});

test('unauthorized scenes, impossible time samples and stale grants are rejected',t=>{
  const {views,issue,tick,job}=fixture(t),row=issue(),other=issue('me','c02');
  tick(1200);
  for(const change of [{visibleMs:999},{visibleMs:99999},{visibleMs:-1},{activeMs:1300},
    {coveredMs:50},{activeMs:500,coveredMs:10001},{activeMs:NaN},{activeMs:3.2},
    {departed:true},{departed:1}]){
    assert.throws(()=>views.report('me',{...row,...change}),{status:400});
  }
  assert.throws(()=>views.report('me',other),{status:404});
  job.allowed=['c02'];
  assert.throws(()=>views.report('me',other),{status:404});
  assert.throws(()=>views.report('me',row),{status:404});
  delete job.allowed;
  job.publication={state:'private',clipIds:[]};
  assert.throws(()=>views.report('me',row),{status:404});
  assert.equal(views.summary('me').impressions,0);
});

test('only saved reactions on the same display count, including a fast click before a report',t=>{
  const {views,issue,tick}=fixture(t);
  const row=issue(),other=issue();
  const action={display:row.display,type:'select',jobId:'film',clipId:'c01'};
  views.action('me',action);
  assert.equal(views.summary('me').impressions,0);
  tick(1200);
  views.report('me',row);
  views.report('me',other);
  views.action('me',action);
  for(const change of [{type:'open'},{type:'finish'},{jobId:'foreign'},{clipId:'c03'}])
    views.action('me',{...action,display:other.display,...change});
  assert.equal(views.summary('me').interacted,1);
  views.action('me',{...action,display:other.display,type:'dislike'});
  assert.equal(views.summary('me').interacted,2);
});

test('one-hour grants, seven-day history, per-session reset and withdrawn jobs',t=>{
  const {views,issue,tick}=fixture(t);
  const mine=issue(),other=issue('other');
  tick(1200);
  views.report('me',mine);
  views.report('other',other);
  views.reset('me');
  assert.throws(()=>views.report('me',mine),{status:410});
  assert.equal(views.summary('me').impressions,0);
  assert.equal(views.summary('other').impressions,1);
  tick(3600000);
  assert.throws(()=>views.report('other',other),{status:410});
  tick(7*86400000-3600000);
  assert.equal(views.summary('other').impressions,0);
  views.expire();
  for(let i=0;i<81;i++){
    const row=issue();
    tick(1200);
    views.report('me',row);
  }
  assert.equal(views.history('me').length,80);
  assert.equal(views.summary('me').impressions,81);
  views.drop('film');
  assert.equal(views.summary('me').impressions,0);
});

test('no credit for a scroll, a background tab, a stalled clock, a pause or a scrub',()=>{
  const m=createMeter('display',10);
  m.sample(0,true,0,false);
  m.sample(450,true,0,false);
  m.sample(600,false);
  m.sample(700,true,0,false);
  m.sample(1100,true,0,false);
  m.sample(1500,true,0,false);
  assert.equal(m.report(),undefined);
  m.sample(1700,true,0,false);
  const view=m.report();
  assert.equal(view.activeMs,0);
  assert.equal(view.coveredMs,0);
  m.sample(1900,true,0,true);
  m.sample(2100,true,0,true);
  m.sample(2300,true,8000,true);
  m.cut();
  m.sample(2400,true,8100,true);
  m.sample(2700,true,8400,true);
  m.sample(3700,true,9400,true);
  m.sample(3800,false);
  m.sample(3900,true,9600,false);
  const play=m.report(true,true);
  assert.equal(play.activeMs,300);
  assert.equal(play.coveredMs,300);
  assert.equal(play.departed,true);
  assert.equal(m.report(true,true),undefined);
});

test('replays add active time without double-counting the same frame ranges',()=>{
  const m=createMeter('display',5);
  for(let i=0;i<=10;i++)m.sample(100*i,true,i*100,true);
  m.cut();
  for(let i=0;i<=10;i++)m.sample(1100+100*i,true,i*100,true);
  const result=m.report();
  assert.equal(result.coveredMs,1000);
  assert.equal(result.activeMs,2000);
});

test('leaving before the impression threshold cannot create a skip or credit a later visit',()=>{
  const meter=createMeter('first',5);
  for(let i=0;i<=8;i++)meter.sample(i*100,true,i*100,true);
  assert.equal(meter.report(true,true),undefined);
  meter.sample(850,false);
  for(let i=0;i<=10;i++)meter.sample(2000+100*i,true,800,false);
  assert.deepEqual(meter.report(true,true),{
    display:'first',visibleMs:1000,activeMs:0,coveredMs:0,departed:false
  });
});

test('quick visible cards survive restart for precisely 24 hours without counting a view',t=>{
  let now=1700000000000;
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const open=()=>createEngagement(db,{clock:()=>now,
    viewerJob:(_,id)=>({id,status:'ready',sourceId:'12'}),
    load:()=>({clips:[{id:'c01',start:0,end:8}]})});
  const views=open();
  const scene={jobId:'first',id:'c01'},prefetched={jobId:'second',id:'c01'};
  views.issue('a',[scene,prefetched]);
  assert.deepEqual(views.shown('a'),[]);
  assert.throws(()=>views.show('b',scene.display),{status:410});
  views.show('a',scene.display);
  now+=500;
  views.show('a',scene.display);
  assert.deepEqual(views.shown('a'),['first:c01']);
  assert.deepEqual(views.shown('b'),[]);
  assert.equal(views.summary('a').impressions,0);
  assert.deepEqual(views.history('a'),[]);
  const restarted=open();
  now+=86400000-501;
  assert.deepEqual(restarted.shown('a'),['first:c01']);
  now++;
  assert.deepEqual(restarted.shown('a'),[]);
  restarted.expire();
  assert.equal(db.prepare('SELECT count(*) n FROM feed_shown').get().n,0);
});

test('scoped delivery cannot create analytics and resetting invalidates stale grants',t=>{
  const {views,job,tick}=fixture(t);
  job.groupId='local-film';
  job.publication={state:'private',clipIds:[]};
  const clip={jobId:job.id,id:'c01'};
  views.issue('me',[clip],false);
  assert.equal(clip.display,undefined);
  views.show('me',clip.delivery);
  tick(1200);
  assert.throws(()=>views.report('me',{display:clip.delivery,visibleMs:1200,
    activeMs:500,coveredMs:500,departed:false}),{status:410});
  assert.deepEqual(views.shown('me'),['film:c01']);
  assert.equal(views.summary('me').impressions,0);
  views.restore('me','file:local-film');
  views.show('me',clip.delivery);
  assert.deepEqual(views.shown('me'),[]);
  views.issue('me',[clip],false);
  views.show('me',clip.delivery);
  views.reset('me');
  assert.deepEqual(views.shown('me'),[]);
  assert.throws(()=>views.show('me',clip.delivery),{status:410});
  views.issue('me',[clip],false);
  views.show('me',clip.delivery);
  views.drop(job.id);
  assert.deepEqual(views.shown('me'),[]);
  assert.throws(()=>views.show('me',clip.delivery),{status:410});
});

test('offline receipts and reactions survive a restart, with live grants and the original clock',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now=1700000000000, granted=true;
  const open=()=>createEngagement(db,{clock:()=>now,
    viewerJob:()=>granted?{id:'movie',status:'ready',sourceId:'12'}:null,
    load:()=>({clips:[{id:'c01',start:0,end:8},{id:'c02',start:9,end:18}]})});
  const delivered=[{jobId:'movie',id:'c01'},{jobId:'movie',id:'c02'}];
  const service=open();
  service.issue('viewer',delivered);
  const {display}=delivered[0];
  service.action('viewer',{display,type:'select',jobId:'movie',clipId:'c01'});
  now+=1300;
  const restarted=open();
  assert.throws(()=>restarted.show('stranger',display),{status:410});
  restarted.report('viewer',{display,visibleMs:1200,activeMs:600,coveredMs:500,departed:true});
  assert.equal(restarted.summary('viewer').interacted,1);
  assert.deepEqual(restarted.shown('viewer'),['movie:c01']);
  granted=false;
  assert.throws(()=>restarted.show('viewer',delivered[1].display),{status:404});
  granted=true;
  now+=3600000;
  assert.throws(()=>open().show('viewer',delivered[1].display),{status:410});
  restarted.expire();
  assert.equal(db.prepare('SELECT count(*) n FROM feed_deliveries').get().n,0);
});

test('a fast scroller cannot push another viewer out of their delivery window',t=>{
  const {views}=fixture(t);
  const clip=()=>({jobId:'film',id:'c01'});
  const other=clip(),old=clip(),fresh=clip();
  views.issue('other',[other]);
  views.issue('me',[old]);
  for(let i=0;i<86;i++)views.issue('me',Array.from({length:48},clip));
  views.issue('me',[fresh]);
  assert.throws(()=>views.show('me',old.display),{status:410});
  views.show('me',fresh.display);
  views.show('other',other.display);
  assert.deepEqual(views.shown('other'),['film:c01']);
});

test('undo renews authorized receipts so a second view suppresses the restored scene again',t=>{
  const {views,issue,job,tick}=fixture(t);
  const first=issue('me','c01',true).display,foreign=issue('other').display;
  const scoped={jobId:'film',id:'c01'};
  views.issue('me',[scoped],false);
  views.show('me',first);
  assert.equal(views.shown('me').length,1);
  assert.deepEqual(views.restore('me','file:unrelated',[first]),[]);
  assert.equal(views.shown('me').length,1);
  const fresh=views.restore('me','file:film',[first,first,foreign,scoped.delivery,'junk']);
  assert.deepEqual(fresh.map(f=>f.previous),[first,scoped.delivery]);
  assert.notEqual(fresh[0].current,first);
  views.show('me',first);
  assert.deepEqual(views.shown('me'),[]);
  views.show('me',fresh[0].current);
  assert.deepEqual(views.shown('me'),['film:c01']);
  tick(1500);
  const report={activeMs:1000,visibleMs:1200,coveredMs:1000,departed:false};
  views.report('me',{display:fresh[0].current,...report});
  assert.equal(views.summary('me').segments.exploration.impressions,1);
  assert.throws(()=>views.report('me',{display:fresh[1].current,...report}),{status:410});
  job.allowed=[];
  assert.deepEqual(views.restore('me','file:film',[first]),[]);
  assert.throws(()=>views.restore('me','file:film',Array(257).fill(first)),{status:400});
});
