// Fixed genre probes exercise the whole discovery + personal feed on identical inputs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bind} from './probe_library.mjs';

// Supply one loopback ranker, or compare several pinned deployments. The first
// request uses normal defaults. Each additional request opts into genre focus.
const [library,demo,...hosts]=process.argv.slice(2);
if(hosts.length===1)hosts.push(hosts[0]);
const cases=JSON.parse(readFileSync(0,'utf8'));
const {input,clips,metadata,eligible,clients}=await bind(library,demo,hosts,cases);
const samples=Array(cases.length);
let cursor=0;
async function run(){
  while(cursor<cases.length){
    const n=cursor++,{votes,movies,genre}=cases[n];
    assert(votes.every(v=>!eligible.includes(v.id)&&metadata.get(v.id)?.genres.includes(genre)));
    const truth=new Set(movies);
    assert(truth.size>0&&movies.every(i=>eligible.includes(i)));
    const preferences=votes.map(v=>({...v,genres:metadata.get(v.id).genres}));
    const outputs=await Promise.all(clients.map(async (client,k)=>{
      const {movieOrder}=await client.discover({mode:'personal',votes,events:[],eligible});
      const page={limit:30,excludedIds:[],blockedGroups:[],shownIds:[],focus:null,favoriteGenres:k>0};
      const {items,slate}=await client.scenes('feed',input,[],preferences,{movieOrder,page});
      const rows=items.slice(0,30).map(i=>clips.get(i.id));
      const top=rows.slice(0,10);
      const groups=list=>new Set(list.map(i=>i.movieId || i.groupId || i.sourceId)).size;
      assert.equal(groups(top),Math.min(10,slate.sources.length));
      const coverage=list=>list.slice(0,10).filter(id=>truth.has(id)).length;
      return {
        candidate:coverage(movieOrder),source:coverage(slate.sources.map(x=>x.key.split(':')[1])),
        any10:top.some(i=>truth.has(i.movieId))?1:0, hits:coverage(top.map(r=>r.movieId)),
        normalized:coverage(top.map(r=>r.movieId))/Math.min(10,truth.size),
        quality:top.reduce((v,r)=>v+r.quality,0)/top.length,
        genres:new Set(top.flatMap(r=>r.genres)).size,
        works:groups(rows),active:top.filter(i=>i.collection==='modern').length,
      };
    }));
    samples[n]={genre,support:truth.size,outputs};
  }
}
await Promise.all(Array.from({length:3},run));
function summary(samples){
  return clients.map((_,k)=>Object.fromEntries(Object.keys(samples[0].outputs[k]).map(name=>
    [name,Number((samples.reduce((s,x)=>s+x.outputs[k][name],0)/samples.length).toFixed(4))])));
}
const genres=[...new Set(samples.map(x=>x.genre))];
console.log(JSON.stringify({cases:samples.length,all:summary(samples),
  byGenre:Object.fromEntries(genres.map(g=>{
    const subset=samples.filter(x=>x.genre===g);
    return [g,{available:subset[0].support,results:summary(subset)}];
  }))}));
