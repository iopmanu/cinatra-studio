import test from 'node:test';
import assert from 'node:assert/strict';
import {createFeedPages} from './pages.mjs';
import {createDiscovery} from './discovery.mjs';
import {createRanker} from './ranker.mjs';
import {filmKey} from './visibility.mjs';

const demo=(id,sourceId)=>({id,title:id,status:'ready',demo:true,sourceId});
const moon=demo('moon','1'),sun=demo('sun','2'),other=demo('other','1');
const share={id:'shared',title:'Shared',shared:true,status:'ready',allowed:['c02']};
const scenes=['c01','c02'].map((id,i)=>({id,start:i*5,end:i*5+5,quality:.7,appeal:.6}));
const ids=r=>r.clips.map(c=>c.jobId+':'+c.id);
const query=(cursor,limit=2)=>'limit='+limit+(cursor?'&cursor='+cursor:'');

// Exercise the real Node HTTP boundary with an in-process Java stand-in. Each
// invocation derives a new slate from the currently authorized candidates.
function fixture(options={}){
  const jobs=[moon,sun,other,share],hidden=new Set(),revoked=new Set(),shown=new Set(),calls=[];
  const state={reverse:false,after:()=>{}};
  const visibility={
    library:()=>jobs.filter(j=>!revoked.has(j.id)),listJobs:()=>jobs.filter(j=>j.demo),
    current:j=>!revoked.has(j.id),hidden:()=>[...hidden].map(filmKey=>({filmKey,title:'Hidden'}))
  };
  const client=createRanker('http://ranker',async (url,{body})=>{
    assert.equal(url,'http://ranker/v2/clips');
    const payload=JSON.parse(body),{candidates,page}=payload;
    calls.push(payload);
    const key=c=>filmKey(jobs.find(j=>j.id===c.sourceId));
    const sources=[...new Set(candidates.map(key))].map(key=>({key,reason:'Ranked'}));
    const rows=candidates.filter(c=>(!page?.focus||page.focus===c.sourceId)&&!page?.blockedGroups.includes(key(c))&&
      !page?.shownIds?.includes(c.id));
    if(state.reverse)rows.reverse();
    const unseen=rows.filter(c=>!page?.excludedIds.includes(c.id));
    const items=unseen.slice(0,page?.limit??unseen.length).map(c=>({
      id:c.id,score:.7,seen:0,affinity:0,selected:false,disliked:false,reason:'Scene'
    }));
    const reply={engine:'cinatra-core/scenes-v2',items,slate:{sources,selected:1,shortlist:1,finalists:1}};
    if(page)reply.page={total:rows.length,hasMore:unseen.length>items.length};
    state.after(reply);
    return Response.json(reply);
  });
  client.lookupMovies=async()=>[];
  client.discover=async()=>({head:{},playable:{},items:[],movieOrder:[]});
  const service=createDiscovery({client,visibility,history:()=>[],manual:()=>[],load:()=>({clips:scenes}),
    shown:owner=>owner==='private-owner'?[...shown]:[]});
  const pages=createFeedPages(options);
  const get=(search='',focus=null,owner='private-owner')=>pages(owner,focus?.id??null,new URLSearchParams(search),
    page=>service.feed(owner,focus,page));
  return {get,jobs,hidden,revoked,calls,state,shown};
}

test('shown cards are separate from cursor state, private and absent from the editor exclusions',async()=>{
  const {get,shown,calls}=fixture();
  const first=await get('limit=2');
  shown.add('moon:c01');
  shown.add('revoked-private:c01');
  const next=await get(query(first.page.nextCursor));
  assert.equal(next.page.total,7);
  assert.equal(calls.at(-1).page.shownIds,undefined);
  assert.deepEqual(calls.at(-1).page.excludedIds,['moon:c01','moon:c02']);
  const fresh=await get('limit=2');
  assert.equal(fresh.page.total,6);
  assert.deepEqual(ids(fresh),['moon:c02','sun:c01']);
  assert.deepEqual(calls.at(-1).page.shownIds,['moon:c01']);
  assert.equal(fresh.clips[0].sceneRank,1);
  assert.equal((await get()).clips.length,6);
  assert.equal((await get('limit=2',null,'other')).page.total,7);
  assert.equal((await get('',moon)).clips.length,2);
  assert.equal((await get('limit=2',moon)).page.total,1);
  shown.add('moon:c02');
  assert.equal((await get('limit=2',moon)).page.total,0);
  assert.equal((await get('limit=2',other)).page.total,2);
});

test('another tab showing a card mid-ranking prevents stale delivery',async()=>{
  const {get,shown,state}=fixture();
  state.after=()=>shown.add('moon:c01');
  await assert.rejects(get('limit=2'),{status:409});
  assert.deepEqual(ids(await get('limit=2')),['moon:c02','sun:c01']);
});

test('grouped windows without a MovieLens ID have one source rank and a shared hide',async()=>{
  const {get,jobs,calls,hidden}=fixture();
  const a={...demo('a',null),groupId:'group'},b={...demo('b',null),groupId:'group'};
  jobs.splice(0,jobs.length,a,b);
  const feed=await get('limit=4');
  assert.deepEqual(feed.clips.map(c=>c.filmKey),Array(4).fill('file:group'));
  assert.deepEqual(feed.clips.map(c=>c.sceneRank),[1,2,3,4]);
  assert.ok(calls.at(-1).candidates.every(c=>c.groupId==='group'));
  const scoped=await get('limit=1',b);
  assert.equal(scoped.clips[0].jobId,'b');
  assert.equal(scoped.sourceOrder.length,2);
  assert.ok(scoped.sourceOrder.every(c=>c.groupId==='group'&&c.sourceRank===1));
  hidden.add('file:group');
  assert.equal((await get('limit=4')).page.total,0);
});

test('old full responses are unchanged, pages cover them once with complete source and scene counts',async()=>{
  const {get,calls}=fixture();
  const all=await get();
  assert.equal(all.clips.length,7);
  assert.equal('page' in all,false);
  assert.equal('page' in calls[0],false);
  assert.deepEqual(ids(await get('mode=feed',moon)),['moon:c01','moon:c02']);
  let cursor;
  const clips=[];
  do{
    const page=await get(query(cursor));
    assert.equal(page.page.total,7);
    assert.deepEqual(page.funnel,all.funnel);
    assert.ok(page.clips.length<=2);
    const sent=calls.at(-1);
    assert.deepEqual(sent.page,{limit:2,excludedIds:clips.map(c=>c.jobId+':'+c.id),blockedGroups:[],focus:null});
    assert.doesNotMatch(JSON.stringify(sent),/private-owner|cursor/i);
    if(cursor)assert.ok(!JSON.stringify(sent).includes(cursor));
    assert.ok(!sent.candidates.some(c=>c.id==='shared:c01'));
    clips.push(...page.clips);
    cursor=page.page.nextCursor;
  }while(cursor&&clips.length<8);
  assert.equal(cursor,null);
  assert.deepEqual(clips,all.clips);
  assert.deepEqual((await get('limit=48')).page,{nextCursor:null,total:7});
});

test('scoped paging filters by job, preserves the full shelf and rejects foreign cursors without ranking',async()=>{
  const {get,calls}=fixture();
  const first=await get('mode=feed&limit=1',moon);
  const cursor=first.page.nextCursor;
  assert.match(cursor,/^[A-Za-z0-9_-]{32}$/);
  assert.equal(first.page.total,2);
  assert.equal(calls[0].page.focus,'moon');
  assert.deepEqual(first.sourceOrder.map(s=>[s.jobId,s.sourceRank]),[['sun',1],['other',2],['moon',2]]);
  for(const args of [[query(cursor),null],[query(cursor),sun],[query(cursor),other],
    [query(cursor),moon,'other-owner'],['limit=2&cursor=',moon],['limit=2&cursor=fake',moon],
    [query(cursor)+'&cursor='+cursor,moon]]){
    await assert.rejects(get(...args),{status:410});
  }
  assert.equal(calls.length,1);
  const second=await get(query(cursor),moon);
  assert.deepEqual(ids(second),['moon:c02']);
  assert.deepEqual(second.page,{nextCursor:null,total:2});
  const mixed=await get('limit=1');
  await assert.rejects(get(query(mixed.page.nextCursor),moon),{status:410});
});

test('invalid page sizes, expiry and bounded cursor storage',async()=>{
  let now=42;
  const {get,calls}=fixture({clock:()=>now,ttlMs:60000});
  for(const raw of ['0','-1','49','2.0','1e1','01',' 1','1&limit=1','']){
    await assert.rejects(get('limit='+raw),{status:400});
  }
  assert.equal(calls.length,0);
  const {page}=await get('limit=1');
  now+=60000;
  await assert.rejects(get(query(page.nextCursor)),{status:410});
  for(const options of [{capacity:1},{perOwner:1},{idBudget:2}]){
    const {get}=fixture(options);
    const first=await get('limit=1'),second=await get('limit=2');
    await assert.rejects(get(query(first.page.nextCursor)),{status:410});
    assert.deepEqual(ids(await get(query(second.page.nextCursor,48))),['sun:c01','sun:c02','other:c01','other:c02','shared:c02']);
  }
});

test('retries do not advance a cursor and a changed ranking excludes exact composite IDs',async()=>{
  const {get,state}=fixture();
  const {page}=await get('limit=2');
  const [one,two]=await Promise.all([get(query(page.nextCursor)),get(query(page.nextCursor))]);
  assert.deepEqual(ids(one),['sun:c01','sun:c02']);
  assert.deepEqual(ids(two),ids(one));
  state.reverse=true;
  const changed=await get(query(page.nextCursor));
  assert.deepEqual(ids(changed),['shared:c02','other:c02']);
  const last=await get(query(changed.page.nextCursor,48));
  assert.deepEqual(ids(last),['other:c01','sun:c02','sun:c01']);
  assert.equal(last.page.nextCursor,null);
});

test('rechecks visibility and hidden film groups on every request, including races',async()=>{
  const {get,state,hidden,revoked,calls}=fixture();
  const {page}=await get('limit=1');
  const next=()=>get(query(page.nextCursor));
  state.after=()=>hidden.add('movie:1');
  await assert.rejects(next(),{status:409});
  state.after=()=>revoked.add('shared');
  await assert.rejects(next(),{status:409});
  state.after=()=>{};
  const result=await next();
  assert.deepEqual(result.page,{total:2,nextCursor:null});
  assert.deepEqual(ids(result),['sun:c01','sun:c02']);
  assert.deepEqual(result.hiddenFilms.map(f=>f.filmKey),['movie:1']);
  assert.deepEqual(calls.at(-1).page.blockedGroups,['movie:1']);
  assert.ok(calls.at(-1).candidates.every(c=>c.sourceId==='sun'));
  hidden.clear();
  assert.deepEqual(ids(await next()),['moon:c02','sun:c01']);
});

test('no candidates, a hidden focus and exhausting a shrinking slate all finish cleanly',async()=>{
  const {get,jobs,hidden,calls}=fixture();
  hidden.add('movie:1');
  assert.deepEqual((await get('limit=1',moon)).page,{total:0,nextCursor:null});
  hidden.clear();
  const {page}=await get('limit=2');
  jobs.splice(1);
  const exhausted=await get(query(page.nextCursor));
  assert.deepEqual(exhausted.clips,[]);
  assert.deepEqual(exhausted.page,{total:2,nextCursor:null});
  const count=calls.length;
  hidden.add('movie:1');
  assert.deepEqual((await get('limit=1')).page,{total:0,nextCursor:null});
  jobs.length=0;
  assert.deepEqual((await get('limit=1')).page,{total:0,nextCursor:null});
  assert.equal(calls.length,count);
});

test('invalid pages fail closed and leave the previous cursor usable',async t=>{
  t.mock.method(console,'warn',()=>{});
  const {get,state}=fixture();
  const {page}=await get('limit=1',moon);
  const next=()=>get(query(page.nextCursor,1),moon);
  for(const corrupt of [
    r=>delete r.page,r=>r.page.total=3,r=>r.page.hasMore=true,
    r=>r.items[0].id='sun:c01',r=>r.items[0].id='moon:c01',r=>r.items[0].id='shared:c01',
    r=>r.items.push(r.items[0]),r=>r.items.length=0,r=>r.slate.sources.pop()
  ]){
    state.after=corrupt;
    await assert.rejects(next(),{status:503});
  }
  state.after=()=>{};
  assert.deepEqual(ids(await next()),['moon:c02']);
});

test('deep concurrent sessions charge each shared prefix once, even as old tokens expire',async()=>{
  const owners=40, count=1140, size=12;
  // At the last continuation one copy per owner fits, two copies do not.
  const page=createFeedPages({capacity:2*owners,perOwner:2,idBudget:owners*count});
  const cursors=new Map();
  const rows=Array.from({length:count},(_,i)=>({jobId:'demo',id:'c'+i}));
  for(let start=0;start<count;start+=size){
    await Promise.all(Array.from({length:owners},async(_,owner)=>{
      const data=await page(owner,null,new URLSearchParams(query(cursors.get(owner),size)),async({excludedIds})=>{
        assert.equal(excludedIds.length,start);
        assert.equal(excludedIds.at(-1),start?'demo:c'+(start-1):undefined);
        return {clips:rows.slice(start,start+size),page:{total:count,hasMore:start+size<count}};
      });
      cursors.set(owner,data.page.nextCursor);
    }));
  }
  assert.ok([...cursors.values()].every(c=>c===null));
});

test('a retried page can fork after re-ranking without sharing new IDs with its sibling',async()=>{
  const {get,state}=fixture({idBudget:5,capacity:3});
  const key=(await get('limit=1')).page.nextCursor;
  const first=await get(query(key,1));
  state.reverse=true;
  const retry=await get(query(key,1));
  assert.notDeepEqual(ids(first),ids(retry));
  const left=await get(query(first.page.nextCursor,48)),right=await get(query(retry.page.nextCursor,48));
  assert.ok(ids(right).includes(ids(first)[0])&&!ids(left).includes(ids(first)[0]));
  assert.ok(ids(left).includes(ids(retry)[0])&&!ids(right).includes(ids(retry)[0]));
});
