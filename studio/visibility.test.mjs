import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {observations} from './catalog.mjs';
import {allows,createVisibility,filmKey,visibleScenes} from './visibility.mjs';

const DAY=86400000, START=1700000000000, DELAY=1000;
const film={id:'sintel',title:'Синтел',sourceId:'80834',demo:true,status:'ready'};
const local={id:'demo',title:'Орбита',sourceId:null,demo:true,status:'ready'};
const studio={...local,id:'studio-only',studioOnly:true};
const analysis={clips:Array.from({length:13},(_,i)=>({id:'c'+String(i+1).padStart(2,'0')}))};
const publish={consent:true,title:'Премьера',clipIds:['c04','c01']};
const ids=rows=>rows.map(row=>row.id);
const keys=(service,owner)=>service.hidden(owner).map(f=>f.filmKey);

// Create the same pre-upgrade tables as server.mjs. Opening the service only
// after seeding rows also exercises the migration and a second process start.
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,owner TEXT,at INTEGER,meta TEXT);
    CREATE TABLE events(owner TEXT,at INTEGER,jobId TEXT,clipId TEXT,type TEXT)`);
  let now=START;
  const examples=()=>new Map([film,local,studio].map(j=>[j.id,j]));
  const open=(delayMs=DELAY)=>createVisibility(db,examples,{clock:()=>now,delayMs});
  const tick=(ms=1)=>{ now+=ms; };
  const add=(id,overrides={},owner='author')=>{
    const job={id,status:'ready',title:'private.mov',description:'private notes',sourceId:null,
      source:{title:'internal metadata'},duration:60,count:13,progress:100,...overrides};
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(id,owner,now,JSON.stringify(job));
    return job;
  };
  const log=(owner,jobId,clipId,type,at=now)=>
    db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(owner,at,jobId,clipId,type);
  const events=owner=>db.prepare('SELECT * FROM events WHERE owner=? ORDER BY at DESC,rowid DESC').all(owner);
  return {db,open,tick,add,log,events};
}

test('publication delay cannot bypass review or exceed the one-day lifetime',t=>{
  const {open}=fixture(t);
  for(const delay of [0,999,-1,1000.5,NaN,'1000',DAY,DAY+1]){
    assert.throws(()=>open(delay),/Invalid publication delay/);
  }
  assert.doesNotThrow(()=>open(1000));
  assert.doesNotThrow(()=>open(DAY-1));
});

test('private projects belong to one studio, public examples exclude studio-only footage from feeds',t=>{
  const {add,open}=fixture(t);
  const job=add('private');
  add('unprocessed',{status:'processing'});
  const v=open();
  assert.deepEqual(v.getJob('author',job.id),{...job,publication:{
    state:'private',serverNow:START,delayMs:DELAY,expiresAt:START+DAY,availableAt:null,title:'',clipIds:[]
  }});
  assert.equal(v.getJob('viewer',job.id),null);
  assert.equal(v.viewerJob('viewer',job.id),null);
  assert.equal(v.current(job,'viewer'),false);
  assert.equal(v.current(job,'author'),true);
  assert.deepEqual(ids(v.listJobs('viewer')),['sintel','demo','studio-only']);
  assert.deepEqual(ids(v.library('author')),['sintel','demo',job.id]);
  for(const user of ['author','viewer'])assert.deepEqual(ids(v.library(user,true)),['sintel','demo']);
  assert.equal(v.viewerJob('viewer','demo'),local);
  assert.equal(v.current(film,'viewer'),true);
  assert.deepEqual(visibleScenes(v.viewerJob('author',job.id),analysis),analysis.clips);
  assert.equal(allows(null,'c01'),false);
  assert.equal(allows({status:'processing'},'c01'),false);
});

test('publication requires the owner, a ready upload and explicit boolean consent',t=>{
  const {add,open}=fixture(t);
  add('private');
  for(const status of ['pending','processing','error'])add(status,{status});
  const v=open();
  const unexpected=()=>assert.fail('Unauthorized requests cannot load the analysis');
  for(const [user,id] of [['viewer','private'],['author','missing'],['author','demo']]){
    for(const body of [publish,null]){
      assert.throws(()=>v.changePublication(user,id,body,unexpected),{status:404});
    }
  }
  for(const status of ['pending','processing','error']){
    assert.throws(()=>v.changePublication('author',status,publish,unexpected),{status:409});
  }
  for(const consent of [undefined,null,false,1,'true',{},[]]){
    assert.throws(()=>v.changePublication('author','private',{...publish,consent},unexpected),{status:400});
  }
  assert.equal(v.getJob('author','private').publication.state,'private');
});

test('only 1–12 unique scenes in this upload and a nonempty public title can be approved',t=>{
  const {add,open}=fixture(t);
  add('private');
  const v=open();
  const change=overrides=>v.changePublication('author','private',{...publish,...overrides},id=>{
    assert.equal(id,'private');
    return analysis;
  });
  for(const title of [undefined,null,'',' \n\t ',42,'a'.repeat(101)]){
    assert.throws(()=>change({title}),{status:400});
  }
  for(const clipIds of [undefined,null,'c01',[],['c01','c01'],['c01','c99'],['c01',null],[1],ids(analysis.clips)]){
    assert.throws(()=>change({clipIds}),{status:400});
  }
  assert.equal(v.getJob('author','private').publication.state,'private');
  const clipIds=ids(analysis.clips).slice(0,12);
  const {publication}=change({clipIds,title:' \nA\t'+'Б'.repeat(98)+' '});
  assert.deepEqual(publication.clipIds,clipIds);
  assert.equal(publication.title,'A '+'Б'.repeat(98));
});

test('only the approved subset and public metadata become visible exactly at the deadline',t=>{
  const {add,open,tick}=fixture(t);
  const job=add('upload',{sourceId:'2571',sourceCheck:{size:8,partBytes:4,checksum:'owner-only'}});
  const v=open();
  assert.equal(v.getJob('author',job.id).sourceCheck.checksum,'owner-only');
  const {publication}=v.changePublication('author',job.id,publish,()=>analysis);
  assert.equal(publication.state,'pending');
  assert.equal(publication.availableAt,START+DELAY);
  tick(DELAY-1);
  assert.equal(v.viewerJob('viewer',job.id),null);
  assert.equal(v.library('author',true).some(j=>j.id===job.id),false);
  assert.throws(()=>v.changePublication('author',job.id,publish,()=>analysis),{status:409});
  tick();
  const shared=v.viewerJob('viewer',job.id);
  assert.equal(v.getJob('viewer',job.id),null);
  assert.equal(v.listJobs('viewer').some(j=>j.id===job.id),false);
  assert.deepEqual(shared,{id:job.id,title:publish.title,sourceId:'2571',status:'ready',
    shared:true,allowed:publish.clipIds,count:2,version:START+DELAY});
  assert.equal(allows(shared,'c04'),true);
  assert.equal(allows(shared,'c02'),false);
  assert.deepEqual(ids(visibleScenes(shared,analysis)),['c01','c04']);
  assert.deepEqual(v.library('viewer').at(-1),shared);
  assert.deepEqual(v.library('viewer',true).at(-1),shared);
  assert.deepEqual(v.library('author',true).at(-1),{...shared,shared:false});
  assert.equal(v.viewerJob('author',job.id).publication.state,'live');
  assert.equal(v.library('author').at(-1).title,job.title);
  assert.equal(v.current(shared,'viewer'),true);
  assert.throws(()=>v.changePublication('author',job.id,publish,()=>analysis),{status:409});
  assert.throws(()=>v.changePublication('viewer',job.id,null),{status:404});
});

test('cancellation and revocation invalidate in-flight ranking, including after republication',t=>{
  const {add,open,tick}=fixture(t);
  const job=add('upload');
  const v=open();
  const change=body=>v.changePublication('author',job.id,body,()=>analysis).publication;
  change(publish);
  tick(500);
  assert.equal(change(null).state,'private');
  tick(DELAY);
  assert.equal(v.viewerJob('viewer',job.id),null);
  change(publish);
  tick(DELAY);
  const old=v.viewerJob('viewer',job.id);
  assert.ok(v.current(old,'viewer'));
  change(null);
  assert.equal(v.current(old,'viewer'),false);
  assert.equal(v.viewerJob('viewer',job.id),null);
  change({...publish,clipIds:['c02']});
  tick(DELAY);
  const latest=v.viewerJob('viewer',job.id);
  assert.equal(v.current(old,'viewer'),false);
  assert.equal(v.current(latest,'viewer'),true);
  assert.deepEqual(ids(visibleScenes(latest,analysis)),['c02']);
  assert.equal(v.current(job,'author'),true);
});

test('publication cannot start at expiry, and old grants expire even before periodic cleanup',t=>{
  const {add,open,tick}=fixture(t);
  add('late');
  add('early');
  const v=open();
  tick(DAY-DELAY-1);
  v.changePublication('author','early',publish,()=>analysis);
  tick();
  assert.throws(()=>v.changePublication('author','late',publish,()=>analysis),{status:409});
  tick(DELAY-1);
  const old=v.viewerJob('viewer','early');
  assert.ok(old && v.current(old,'viewer'));
  tick();
  assert.equal(v.getJob('author','early'),null);
  assert.equal(v.viewerJob('viewer','early'),null);
  assert.equal(v.current(old,'viewer'),false);
  assert.deepEqual(ids(v.library('viewer',true)),['sintel','demo']);
});

test('film identity spans different uploads, while unlinked files and viewer profiles stay separate',t=>{
  const {add,open,events}=fixture(t);
  const other=add('copy',{sourceId:film.sourceId});
  const v=open();
  assert.equal(filmKey(film),'movie:80834');
  assert.equal(filmKey(other),filmKey(film));
  assert.equal(filmKey(local),'file:demo');
  v.record('author',film,'c01','dislike');
  v.record('author',other,'c03','dislike');
  v.record('author',local,'c02','dislike');
  v.record('viewer',film,'c04','dislike');
  assert.deepEqual(keys(v,'author'),['file:demo','movie:80834']);
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  v.restore('author','movie:80834');
  v.restore('author','movie:80834');
  assert.deepEqual(keys(v,'author'),['file:demo']);
  assert.deepEqual(events('author').map(e=>e.jobId),['demo']);
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  v.reset('author');
  assert.deepEqual(v.hidden('author'),[]);
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  v.record('viewer',film,'c04','undislike');
  assert.deepEqual(v.hidden('viewer'),[]);
});

test('hidden films outlive the 80-event ranking window and can be restored individually after restart',t=>{
  const {open,tick,events}=fixture(t);
  const v=open();
  v.record('viewer',film,'c01','select');
  v.record('viewer',film,'c01','dislike');
  for(let i=0;i<91;i++){
    tick();
    v.record('viewer',local,'c02','open');
  }
  assert.equal(events('viewer').slice(0,80).some(e=>e.type==='dislike'),false);
  const restarted=open();
  assert.deepEqual(restarted.hidden('viewer'),[{filmKey:'movie:80834',title:'Синтел'}]);
  for(const invalid of [null,undefined,42,{},'sintel','movie:','movie:a','movie:12345678901','file:','file:x/y','file:'+'x'.repeat(65)]){
    assert.throws(()=>restarted.restore('viewer',invalid),{status:400});
  }
  assert.deepEqual(keys(restarted,'viewer'),['movie:80834']);
  restarted.restore('viewer','movie:80834');
  assert.deepEqual(restarted.hidden('viewer'),[]);
  const history=events('viewer');
  assert.equal(history.filter(e=>e.type==='open').length,91);
  assert.deepEqual(history.filter(e=>e.jobId===film.id).map(e=>e.type),['select']);
  assert.deepEqual(open().hidden('viewer'),[]);
});

test('hide lasts seven days from the last negative decision and expires at the exact boundary',t=>{
  const {db,open,tick}=fixture(t);
  const v=open();
  v.record('viewer',local,'c01','dislike');
  v.record('author',local,'c02','dislike');
  tick(DAY);
  v.record('viewer',local,'c02','dislike');
  tick(6*DAY-1);
  assert.equal(v.hidden('author').length,1);
  tick();
  assert.deepEqual(v.hidden('author'),[]);
  v.expire();
  assert.equal(v.hidden('viewer').length,1);
  tick(DAY);
  assert.deepEqual(v.hidden('viewer'),[]);
  v.expire();
  assert.equal(db.prepare('SELECT count(*) n FROM hidden_films').get().n,0);
});

test('private titles never appear in viewer history, including after revocation and deletion',t=>{
  const {add,open,tick}=fixture(t);
  const v=open();
  for(const job of [add('file'),add('linked',{sourceId:film.sourceId})]){
    v.changePublication('author',job.id,publish,()=>analysis);
    tick(DELAY);
    v.record('viewer',v.viewerJob('viewer',job.id),'c01','dislike');
    assert.equal(v.hidden('viewer')[0].title,publish.title);
    v.changePublication('author',job.id,null);
    assert.equal(v.hidden('viewer').some(f=>f.title===job.title||f.title===publish.title),false);
    v.drop(job.id);
  }
  assert.deepEqual(v.hidden('viewer'),[{filmKey:filmKey(film),title:film.title}]);
});

test('a failed reaction insert rolls back both the prior negative event and its hidden marker',t=>{
  const {db,open,events}=fixture(t);
  const v=open();
  v.record('viewer',film,'c01','dislike');
  const before=events('viewer');
  db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON events
    BEGIN SELECT RAISE(ABORT,'forced failure'); END;`);
  assert.throws(()=>v.record('viewer',film,'c02','undislike'),/forced failure/);
  assert.throws(()=>v.record('viewer',local,'c02','dislike'),/forced failure/);
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  assert.deepEqual(events('viewer'),before);
  assert.equal(db.isTransaction,false);
});

test('migration considers the latest decision per scene, same-time row order, owner and original TTL',t=>{
  const {add,open,tick,log}=fixture(t);
  add('private');
  log('viewer','private','c01','dislike');
  log('viewer','missing','c01','dislike');
  log('viewer',local.id,'c01','dislike',START-7*DAY);
  for(const [index,choice] of ['select','deselect','undislike'].entries()){
    const clip='c0'+(index+2);
    log('viewer',local.id,clip,'dislike');
    log('viewer',local.id,clip,choice);
  }
  log('viewer',film.id,'c01','dislike',START-7*DAY+1);
  log('viewer',film.id,'c01','finish');
  log('author','private','c01','dislike');
  for(let i=0;i<90;i++)log('viewer',local.id,'c01','open');
  const v=open();
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  assert.deepEqual(keys(v,'author'),['file:private']);
  tick();
  assert.deepEqual(v.hidden('viewer'),[]);
  // Startup must not replay legacy history over decisions made after migration.
  v.reset('author');
  assert.deepEqual(open().hidden('author'),[]);
});

test('restoring a migrated movie clears duplicate legacy dislikes across scenes and uploads',t=>{
  const {add,open,events,log}=fixture(t);
  const copy=add('copy',{sourceId:film.sourceId});
  log('author',film.id,'c01','dislike',START-30);
  log('author',film.id,'c02','dislike',START-20);
  log('author',copy.id,'c02','dislike',START-10);
  log('viewer',film.id,'c01','dislike');
  const v=open();
  assert.deepEqual(keys(v,'author'),['movie:80834']);
  v.restore('author','movie:80834');
  assert.deepEqual(v.hidden('author'),[]);
  const sources=new Map([[film.id,film],[copy.id,copy]]);
  assert.deepEqual(observations(events('author'),sources).filter(e=>e.type==='dislike'),[]);
  assert.deepEqual(keys(v,'viewer'),['movie:80834']);
  assert.equal(observations(events('viewer'),sources)[0].type,'dislike');
});

test('a replacement publication removes old private scenes from the discovery profile',t=>{
  const {add,open,events,tick}=fixture(t);
  const job=add('upload',{sourceId:'2'});
  const v=open();
  const change=grant=>v.changePublication('author',job.id,grant,()=>analysis);
  const project=()=>observations(events('viewer'),new Map(v.library('viewer',true).map(j=>[j.id,j])));
  change(publish);
  tick(DELAY);
  v.record('viewer',v.viewerJob('viewer',job.id),'c01','finish');
  assert.deepEqual(project(),[{id:'upload:c01',movieId:'2',type:'finish'}]);
  change(null);
  assert.deepEqual(project(),[]);
  change({...publish,clipIds:['c02']});
  tick(DELAY);
  v.record('viewer',v.viewerJob('viewer',job.id),'c02','select');
  assert.deepEqual(project(),[{id:'upload:c02',movieId:'2',type:'select'}]);
  assert.equal(events('viewer').length,2);
});

test('different windows of a local film share one block and replay never resurrects it',t=>{
  const {open,tick,events}=fixture(t);
  const a={...local,id:'a',groupId:'classic'},b={...local,id:'b',groupId:'classic'};
  assert.equal(filmKey(a),'file:classic');
  assert.equal(filmKey(a),filmKey(b));
  assert.equal(filmKey({...a,sourceId:'911'}),'movie:911');
  const before=open(),request='a'.repeat(32);
  assert.throws(()=>before.record('user',a,'c01','dislike','bad'),{status:400});
  assert.equal(before.record('user',a,'c01','dislike',request),true);
  assert.deepEqual(keys(before,'user'),[filmKey(b)]);
  tick(1500);
  const after=open();
  assert.equal(after.record('user',a,'c01','dislike',request),false);
  assert.equal(events('user').length,1);
  assert.equal(after.restore('user',filmKey(b)),true);
  assert.equal(after.record('user',a,'c01','dislike',request),false);
  assert.deepEqual(keys(after,'user'),[]);
  assert.equal(after.record('user',b,'c01','dislike','b'.repeat(32)),true);
  after.reset('user');
  assert.equal(after.record('user',b,'c01','dislike','b'.repeat(32)),false);
  assert.deepEqual(keys(after,'user'),[]);
});

test('catalogue veto follows ratings without copying state, mixing owners or leaking a filename',t=>{
  const {db,add,tick}=fixture(t);
  add('unpublished',{sourceId:'11'});
  const rejected=new Map([['me',['80834','7','11']]]);
  const ratings={
    rejected:owner=>rejected.get(owner)??[],
    removeRejection:(owner,id)=>rejected.set(owner,rejected.get(owner).filter(v=>v!==id))
  };
  const open=()=>createVisibility(db,()=>new Map([[film.id,film]]),{
    publicTitles:{'7':'Seven'},ratings,clock:()=>START
  });
  const v=open();
  assert.deepEqual(v.hidden('me'),[
    {filmKey:'movie:80834',title:'Синтел',rejected:true},
    {filmKey:'movie:7',title:'Seven',rejected:true}
  ]);
  assert.deepEqual(new Set(v.excludedIds('me')),new Set(['80834','7','11']));
  assert.deepEqual(v.hidden('other'),[]);
  assert.deepEqual(v.excludedIds('other'),[]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hidden_films').get().n,0);
  // Deleting viewing history must not erase ratings. Changing a rating must
  // not clear a separate hide that the viewer made in the feed.
  v.reset('me');
  assert.equal(v.hidden('me').length,2);
  v.hideTitle('me','7','f'.repeat(32));
  assert.equal(v.hidden('me').length,2);
  assert.throws(()=>v.reopen('me','movie:7'),{status:409});
  assert.equal(v.hidden('me').length,2);
  rejected.set('me',['80834']);
  assert.throws(()=>v.reopen('me','movie:7',true),{status:409});
  assert.deepEqual(v.hidden('me')[0],{filmKey:'movie:7',title:'Seven'});
  assert.equal(v.reopen('me','movie:7'),true);
  assert.deepEqual(v.excludedIds('me'),['80834']);
  tick();
  assert.equal(open().reopen('me','movie:80834',true),true);
  assert.deepEqual(open().hidden('me'),[]);
  assert.deepEqual(rejected.get('me'),[]);
});

test('restoring a rejected, hidden film clears both vetoes and exactly its local dislike',t=>{
  const {db,events}=fixture(t);
  const rejected=new Set(['80834']);
  const v=createVisibility(db,()=>new Map([[film.id,film]]),{
    clock:()=>START,ratings:{rejected:()=>[...rejected],removeRejection:(_,id)=>rejected.delete(id)}
  });
  v.record('me',film,'c01','dislike');
  v.record('me',local,'c02','dislike');
  assert.equal(v.hidden('me').filter(h=>h.filmKey==='movie:80834').length,1);
  assert.throws(()=>v.reopen('me','movie:80834','true'),{status:409});
  assert.equal(events('me').length,2);
  assert.equal(v.reopen('me','movie:80834',true),true);
  assert.deepEqual(events('me').map(e=>e.jobId),['demo']);
  assert.equal(rejected.size,0);
  assert.equal(v.reopen('me','movie:80834'),false);
  assert.deepEqual(keys(v,'me'),['file:demo']);
});
