// Evaluate an explicit date range, using anonymous future labels from a private
// temporal split. Redirect an unmodified neighbor_snapshot JSONL file to stdin.
// No individual histories or predictions are written to disk.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRanker} from '../ranker.mjs';
import {assess,distribution,summarize} from './future-metrics.mjs';

const [bound,...hosts]=process.argv.slice(2);
assert(/^[1-9]\d{3}$/.test(bound)&&hosts.length>=1&&hosts.length<=4);
const since=Number(bound);
for(const u of hosts)assert.match(u,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
const clients=hosts.map(url=>createRanker(url));
assert((await Promise.all(clients.map(c=>c.health()))).every(h=>h.ready));
const data=readFileSync(0,'utf8').trim().split('\n').map(line=>JSON.parse(line));
const size=60;
const reference=await clients[0].movies({since,limit:size});
const allowed=new Set();
assert(reference.total>size&&reference.total<=100000);
for(let offset=0;offset<reference.total;offset+=size){
  const pages=await Promise.all(clients.map(c=>c.movies({since,limit:size,offset,mode:'popular'})));
  for(const page of pages){
    assert.equal(page.total,reference.total);
    assert.equal(page.catalogSize,reference.catalogSize);
    assert.equal(page.items.length,Math.min(size,page.total-offset));
    assert(page.items.every((m,i)=>m.year>=since&&m.rank===offset+i+1));
  }
  for(const movie of pages[0].items)allowed.add(movie.id);
}
assert.equal(allowed.size,reference.total);
const order=['popular',...clients.map((_,i)=>'model'+i)];
const picks=order.map(()=>Array(data.length));
const outcomes=Array(data.length);
let next=0;
async function run(){
  while(next<data.length){
    const i=next++,r=data[i],signals=r.votes;
    const excluded=new Set(signals.map(s=>s.id));
    assert.equal(excluded.size,signals.length);
    const visible=allowed.size-signals.filter(x=>allowed.has(x.id)).length;
    const gold={votes:signals,positive:r.positive.filter(id=>allowed.has(id)),lower:r.lower.filter(id=>allowed.has(id))};
    const good=new Set(gold.positive),low=new Set(gold.lower);
    const pages=await Promise.all([clients[0].movies({since,limit:size,signals,mode:'popular'}),
      ...clients.map(c=>c.movies({since,signals,limit:size}))]);
    outcomes[i]=pages.map(({items,total},j)=>{
      assert.equal(total,visible);
      assert.equal(items.length,size);
      assert(items.every((m,k)=>m.year>=since&&allowed.has(m.id)&&!excluded.has(m.id)&&m.rank===k+1));
      const ids=items.map(m=>m.id);
      assert.equal(new Set(ids).size,size);
      picks[j][i]=ids;
      const result=assess(gold,ids);
      for(const k of [10,24,60]){
        const row=ids.slice(0,k);
        const hits=row.filter(id=>good.has(id)).length;
        const others=row.filter(id=>low.has(id)).length;
        result['positive'+k]=hits;
        result['lower'+k]=others;
        result['net'+k]=hits-others;
        if(good.size)result['recall'+k]=hits/good.size;
        result['changed'+k]=row.filter((id,pos)=>id!==pages[0].items[pos].id).length;
      }
      return result;
    });
  }
}
await Promise.all(Array.from({length:2},run));
const exposures=picks.map(rows=>{
  const counts=new Map();
  for(const ids of rows)for(const id of ids.slice(0,10))counts.set(id,(counts.get(id)||0)+1);
  return {...distribution(rows),mostFrequent:Math.max(...counts.values()),
    reached60:new Set(rows.flat()).size};
});
console.log(JSON.stringify({order,since,profiles:data.length,catalog:reference.catalogSize,
  eligible:allowed.size,exposures,metrics:summarize(outcomes,1)}));
