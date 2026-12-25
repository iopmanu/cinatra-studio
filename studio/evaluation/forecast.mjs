// Usage: pipe uncompressed local post-2019 JSONL into a private loopback test.
// No account IDs, vote histories, predictions or movie labels in output.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRanker} from '../ranker.mjs';
import {bind} from './probe_library.mjs';
import {assess,distribution,summarize} from './future-metrics.mjs';

// --omit=keep,rejected,rated takes one explicit policy per host. The
// reference remains the first service. The cold start receives no history.
const [mode,library,demo,...args]=process.argv.slice(2);
const option=args[0]?.startsWith('--omit=')?args.shift():null;
const hosts=args;
const policies=option?option.slice(7).split(','):hosts.map(()=>'keep');
assert.equal(policies.length,hosts.length);
assert(policies.every(s=>['keep','rejected','rated'].includes(s)));
assert(['local','official'].includes(mode)&&hosts.length>0&&hosts.length<=5);
for(const url of hosts)assert.match(url,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
const rows=readFileSync(0,'utf8').trim().split('\n').map(line=>JSON.parse(line));
const clips=mode==='local'?await bind(library,demo,hosts,rows):null;
const read=file=>JSON.parse(readFileSync(new URL(file,import.meta.url),'utf8'));
const eligible=clips?.eligible??[...new Set(read('../library/official-scenes.json').map(s=>s.movieId))];
const clients=clips?.clients??hosts.map(url=>createRanker(url));
assert((await Promise.all(clients.map(c=>c.health()))).every(h=>h.ready));
const initial=await Promise.all(hosts.map(async url=>{
  const response=await fetch(url+'/health',{redirect:'error',signal:AbortSignal.timeout(3000)});
  assert(response.ok);
  return response.json();
}));
if(clips){
  assert(clients.every(client=>client.state().indexedScenes===clips.input.length),'Expected indexed serving');
  for(const r of rows)assert(r.votes.every(v=>clips.metadata.has(v.id)));
}
const allowed=new Set(eligible);
for(const r of rows)assert([...r.positive,...r.lower].every(id=>allowed.has(id)));
const page={limit:12,excludedIds:[],blockedGroups:[],focus:null};
async function order(service,votes,omit='keep'){
  const blockedIds=votes.filter(v=>omit==='rated'||(omit==='rejected'&&v.weight<0))
    .map(v=>v.id).filter(id=>allowed.has(id));
  const blocked=new Set(blockedIds);
  const subset=blocked.size?eligible.filter(id=>!blocked.has(id)):eligible;
  if(!clips){
    const {items:signals}=await service.discover({mode:'profile',votes,events:[],eligible:[],blockedIds});
    const result=await service.movies({eligibleIds:subset,signals,limit:12,blockedIds});
    assert.equal(result.total,subset.length);
    return result.items.map(m=>m.id);
  }
  const {movieOrder}=await service.discover({mode:'personal',votes,events:[],eligible:subset,blockedIds});
  const preferences=votes.map(v=>({...v,genres:clips.metadata.get(v.id)?.genres??[]}));
  const window={...page,blockedGroups:blockedIds.map(id=>'movie:'+id)};
  const candidates=blocked.size?clips.input.filter(c=>!blocked.has(c.movieId)):clips.input;
  const reply=await service.scenes('feed',candidates,[],preferences,{movieOrder,page:window});
  return reply.items.map(r=>{
    const data=clips.clips.get(r.id);
    return data.movieId||'file:'+(data.groupId||data.sourceId);
  });
}
const neutral=await Promise.all(clients.map(c=>order(c,[])));
const pages=Array.from({length:clients.length+1},()=>Array(rows.length));
let next=0;
async function run(){
  while(next<rows.length){
    const i=next++,{votes}=rows[i];
    const result=await Promise.all(clients.map((c,j)=>order(c,votes,policies[j])));
    pages[0][i]=neutral[0];
    result.forEach((page,j)=>{pages[j+1][i]=page});
    if((i+1)%2000===0)console.error('evaluated',i+1);
  }
}
await Promise.all(Array.from({length:3},run));
const scored=rows.map((r,i)=>pages.map(p=>assess(r,p[i])));
function totals(keep){
  const data=scored.filter((_,i)=>keep(rows[i]));
  return data.length?{n:data.length,metrics:summarize(data,1)}:null;
}
console.log(JSON.stringify({mode,eligible:eligible.length,scenes:clips?.input.length||0,
  ...(option?{policies}:{}),models:initial.map(r=>r.movies.affinityRows),base:1,order:['neutral',...clients.map((_,i)=>'service'+i)],
  commonNeutral:neutral.every(p=>JSON.stringify(p)===JSON.stringify(neutral[0])),
  all:totals(()=>true),short:totals(r=>r.votes.length<=8),positiveOnly:totals(r=>r.votes.every(v=>v.weight>0)),
  distribution:pages.map(distribution)}));
