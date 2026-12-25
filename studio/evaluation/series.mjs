import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createRanker} from '../ranker.mjs';
import {assess,distribution,summarize} from './future-metrics.mjs';
// Feed the dev partition to the unmodified service before GroupSpacing.
// Only anonymous, aggregate metrics, never the original votes or predictions.
const [server,resource]=process.argv.slice(2);
assert.match(server,/^http:\/\/(127\.0\.0\.1|localhost):[0-9]+$/);
const rows=readFileSync(0,'utf8').trim().split('\n').map(line=>JSON.parse(line));
const series=JSON.parse(readFileSync(resource,'utf8'));
// This experiment predates the later TMDB additions. Preserve its original inventory.
const original=JSON.parse(readFileSync(new URL('../library/official/evidence.json',import.meta.url),'utf8')).slice(0,1413);
const eligibleIds=[...new Set(original.map(s=>s.movieId))];
assert.equal(eligibleIds.length,675);
const client=createRanker(server);
await client.health();
const grid=[ [0,0],[1,.04],[1,.1],[2,.04],[2,.10],[3,.04],[3,.1],[3,.15] ];
const pages=grid.map(()=>Array(rows.length)),metrics=Array(rows.length);
let cursor=0;
function arrange(items,locked,[gap,maxLoss]){
 // Only the top ten enter the metrics. Later rotations cannot affect them.
 const recent=new Map(),result=[...items];
 for(let i=0;i<10;i++){
    const repeat=m=>(series[m.id]||[]).some(g=>recent.get(g)>=i-gap);
    const here=result[i];
    if(!locked.has(here.id)&&repeat(here)){
        for(let j=i+1;j<=Math.min(i+12,result.length-1);j++){
            const next=result[j];
            if(locked.has(next.id))break;
            if(!repeat(next)&&next.score>=here.score-maxLoss){
                result.splice(i,0,...result.splice(j,1));
                break;
            }
        }
    }
    for(const g of series[result[i].id]||[])recent.set(g,i);
 }
 return result.slice(0,10).map(x=>x.id);
}
function score(row,page){
 const overlap=(a,b)=>(series[a]||[]).some(g=>(series[b]||[]).includes(g));
 const count=gap=>page.filter((id,i)=>page.slice(Math.max(0,i-gap),i).some(other=>overlap(id,other))).length;
 return {...assess(row,page),adjacentHits:count(1),nearHits:count(3),repeatHits:count(10),adjacent:Number(count(1)>0),near:Number(count(3)>0)};
}
async function run(){
 while(cursor<rows.length){
   const i=cursor++, r=rows[i],votes=r.votes;
   const {items:signals}=await client.discover({mode:'profile',votes,events:[],eligible:[]});
   const {items}=await client.movies({eligibleIds,signals,limit:24});
   const locked=new Set(signals.filter(x=>Math.abs(x.weight)===1).map(x=>x.id));
   metrics[i]=grid.map((setting,k)=>score(r,pages[k][i]=arrange(items,locked,setting)));
   if(i%3000===0) console.error(i);
 }
}
await Promise.all(Array.from({length:4},run));
console.log(JSON.stringify({grid,profiles:rows.length,distribution:pages.map(distribution),metrics:summarize(metrics)}));
