// Reads anonymized cases from pairs.py on stdin. Writes aggregate metrics only.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {candidate,createRanker} from '../ranker.mjs';

const [library,demo,...hosts]=process.argv.slice(2);
assert(library && demo && hosts.length);
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const {eligible:population,cases}=read(0);
const jobs=[{id:'demo'},...read(join(library,'manifest.json')).filter(m=>!m.studioOnly)];
const eligible=jobs.flatMap(j=>j.sourceId?[String(j.sourceId)]:[]);
const services=hosts.map(host=>{
  assert.match(host,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
  return createRanker(host);
});
// Lookup each movie exactly once. Both services use identical metadata and candidates.
const ids=[...new Set([...eligible,...cases.flatMap(c=>c.votes.map(v=>v.id))])];
const metadata=new Map();
for(let i=0;i<ids.length;i+=100){
  for(const m of await services[0].lookupMovies(ids.slice(i,i+100)))metadata.set(m.id,m);
}
assert.equal(metadata.size,ids.length);
const input=jobs.flatMap(j=>{
  const m=metadata.get(String(j.sourceId));
  const clips=read(join(j.id==='demo'?demo:join(library,j.id),'analysis.json')).clips;
  return clips.map(c=>candidate({...j,source:m?{...m,score:m.sourceScore}:undefined},c,'feed'));
});
const movie=new Map(input.map(c=>[c.id,c.movieId]));
const results=services.map(()=>({correct:0,likedTop10:0,otherTop10:0,won:0,lost:0}));
const coldVotes={mode:'personal',votes:[],events:[],eligible};
const cold=await Promise.all(services.map(async s=>{
  const {movieOrder}=await s.discover(coldVotes);
  const {items}=await s.scenes('feed',input,[],[],{movieOrder});
  return items.map(row=>movie.get(row.id));
}));
for(const {votes,preferred,other} of cases){
  assert(eligible.includes(preferred)&&eligible.includes(other)&&preferred!==other);
  assert(votes.every(v=>!eligible.includes(v.id)));
  const preferences=votes.map(v=>({...v,genres:metadata.get(v.id).genres}));
  // Freeze film retrieval for a paired comparison of scene policies.
  const {movieOrder}=await services[0].discover({mode:'personal',votes,events:[],eligible});
  const lists=await Promise.all(services.map(s=>s.scenes('feed',input,[],preferences,{movieOrder})));
  let baseline;
  for(const [i,{items}] of lists.entries()){
    const order=items.map(row=>movie.get(row.id));
    const left=order.indexOf(preferred),right=order.indexOf(other);
    assert(left>=0 && right>=0);
    const correct=left<right;
    if(i===0)baseline=correct;
    const r=results[i];
    const neutral=cold[i].indexOf(preferred)<cold[i].indexOf(other);
    r.neutral=(r.neutral??0)+Number(neutral);
    r.wonVsNeutral=(r.wonVsNeutral??0)+Number(correct&&!neutral);
    r.lostVsNeutral=(r.lostVsNeutral??0)+Number(!correct&&neutral);
    r.correct+=Number(correct);
    r.likedTop10+=Number(left<10);
    r.otherTop10+=Number(right<10);
    r.won+=Number(correct&&!baseline);
    r.lost+=Number(!correct&&baseline);
  }
}
console.log(JSON.stringify({population,profiles:cases.length,scenes:input.length,results}));
