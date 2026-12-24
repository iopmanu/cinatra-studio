// Paired comparisons against one or more local rankers. No interactions are recorded.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bind} from './probe_library.mjs';

const [library,demo,...hosts]=process.argv.slice(2);
const cases=JSON.parse(readFileSync(0,'utf8'));
const {input,metadata,eligible,clients}=await bind(library,demo,hosts,cases);
const ids=new Map(input.map((r,i)=>[r.id,i]));
const orders=[];
const tasks=[];
for(const movieId of eligible){
  const candidates=input.filter(i=>i.movieId===movieId);
  if(candidates.length<4)continue;
  for(const {genre,votes} of cases){
    assert(votes.every(v=>!eligible.includes(v.id)&&metadata.get(v.id)?.genres.includes(genre)));
    const preferences=votes.map(v=>({...v,genres:metadata.get(v.id).genres}));
    tasks.push({movieId,candidates,genre,preferences});
  }
}
let cursor=0;
async function run(){
  while(cursor<tasks.length){
    const n=cursor++,{movieId,candidates,genre,preferences}=tasks[n];
    const result=await Promise.all(clients.map(c=>c.scenes('feed',candidates,[],preferences,{movieOrder:[movieId]})));
    const series=result.map(r=>r.items.map(row=>ids.get(row.id)));
    const base=new Map(result[0].items.map(r=>[r.id,r.score]));
    for(const r of result.slice(1)){
      assert.equal(r.items.length,base.size);
      for(const row of r.items)assert.equal(row.score,base.get(row.id));
    }
    orders[n]={movieId,genre,series};
  }
}
await Promise.all(Array.from({length:4},run));
console.log(JSON.stringify({rows:input.map(c=>[c.id,c.movieId,c.genres,c.quality]),orders}));
