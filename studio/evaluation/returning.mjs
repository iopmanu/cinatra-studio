// First-page movie retrieval for returning accounts, explicit feedback only.
// Feed private JSONL via stdin. This program outputs no individual rows.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRanker} from '../ranker.mjs';
import {assess,distribution,summarize} from './future-metrics.mjs';
const hosts=process.argv.slice(2);
assert(hosts.length>=2 && hosts.length<=5);
for(const u of hosts) assert.match(u,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
const clients=hosts.map(url=>createRanker(url));
assert((await Promise.all(clients.map(c=>c.health()))).every(h=>h.ready));
const data=readFileSync(0,'utf8').trim().split('\n').map(s=>JSON.parse(s));
const order=['popular',...hosts.map((_,i)=>'model'+i)];
const pages=order.map(()=>Array(data.length));
const outcomes=Array(data.length);
const fingerprints=await Promise.all(clients.map(async c=>await c.movies({limit:24})));
for(const p of fingerprints) assert.deepEqual(p,fingerprints[0]);
const catalog=fingerprints[0].catalogSize;
let next=0;
async function run(){
  while(next<data.length){
    const i=next++,r=data[i],signals=r.votes;
    const excluded=new Set(signals.map(s=>s.id));
    assert.equal(excluded.size,signals.length);
    assert(signals.every(s=>Math.abs(s.weight)===1));
    const replies=await Promise.all([
      clients[0].movies({mode:'popular',signals,limit:12}),
      ...clients.map(c=>c.movies({signals,limit:12}))
    ]);
    outcomes[i]=replies.map((page,j)=>{
      assert.equal(page.catalogSize,catalog);
      assert.equal(page.total,catalog-excluded.size);
      assert(page.items.length===12&&page.items.every((v,k)=>v.rank===k+1&&!excluded.has(v.id)));
      const top=page.items.slice(0,10);
      const ids=top.map(m=>m.id);
      pages[j][i]=ids;
      const sample=assess(r,ids);
      assert.equal(sample.distinct10,10);
      assert(!sample.inHistory10);
      const recent=new Set(top.filter(m=>m.year>=2020).map(m=>m.id));
      const genres=new Set(top.flatMap(m=>m.genres).filter(g=>g!=='IMAX'&&g!=='(no genres listed)'));
      const idx=new Map(ids.map((id,k)=>[id,k]));
      let wins=0,n=0;
      for(const a of r.positive)for(const b of r.lower){
        if(!idx.has(a)&&!idx.has(b))continue;
        n++;
        wins+=Number((idx.get(a)??10)<(idx.get(b)??10));
      }
      return {...sample,recent10:recent.size,genres10:genres.size,
        recentPositive10:r.positive.filter(k=>recent.has(k)).length,
        recentLower10:r.lower.filter(k=>recent.has(k)).length,
        net10:sample.positive10-sample.lower10,
        ...(r.positive.length&&r.lower.length?{judged10:(wins+(r.positive.length*r.lower.length-n)/2)/(r.positive.length*r.lower.length)}:{})};
    });
  }
}
await Promise.all(Array.from({length:3},run));
const segments={};
for(const [name,keep] of Object.entries({all:()=>true,short:r=>r.votes.length<=10,
        mixed:r=>r.votes.some(v=>v.weight<0),long:r=>r.votes.length===20})){
  const rows=outcomes.filter((_,i)=>keep(data[i]));
  if(rows.length)segments[name]={profiles:rows.length,metrics:summarize(rows,1)};
}
const diversity=pages.map(rows=>{
  const freq=new Map();
  for(const ids of rows)for(const id of ids)freq.set(id,(freq.get(id)||0)+1);
  return {...distribution(rows),mostFrequent:Math.max(...freq.values())};
});
console.log(JSON.stringify({order,catalog,profiles:data.length,distribution:diversity,segments}));
