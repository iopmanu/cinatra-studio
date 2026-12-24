// Simulate page transitions on two local, isolated JVMs. Read-only, no real
// identities or grants. Reject every difference except numerical roundoff
// in the old affinity accumulator.
import assert from 'node:assert/strict';
import {bind} from './probe_library.mjs';

const [library,demo,...hosts]=process.argv.slice(2);
assert.equal(hosts.length,2);
const {input,metadata,clients,eligible}=await bind(library,demo,hosts,[{votes:[]}]);
assert(input.length>72 && eligible.length>=16);
const group=c=>c.movieId?'movie:'+c.movieId:'file:'+(c.groupId||c.sourceId);
const positions=new Map(input.map(c=>[c.id,c]));
let requests=0,rows=0,maxAffinityDelta=0;
let seed=220721;
function rand(n) {
  seed=(1664525*seed+1013904223)>>>0;
  return Math.floor(seed*n/2**32);
}
function sample(list,n) {
  const left=list.slice();
  return Array.from({length:n},()=>left.splice(rand(left.length),1)[0]);
}
function same(before,after) {
  ++requests;
  assert.equal(before.items.length,after.items.length);
  for (const [i,current] of after.items.entries()) {
    const previous=before.items[i];
    assert.equal(current.id,previous.id);
    const difference=Math.abs(previous.affinity-current.affinity);
    assert(difference<=1e-12);
    maxAffinityDelta=Math.max(difference,maxAffinityDelta);
    current.affinity=previous.affinity;
    ++rows;
  }
  assert.deepEqual(after,before);
}
for(let i=0;i<72;i++){
  const votes=sample(eligible,i%16).map((id,k)=>({id,weight:k%4===3?-1:1}));
  const preferences=votes.map(v=>({...v,genres:metadata.get(v.id)?.genres??[]}));
  const blockedGroups=sample(eligible,i%9).map(id=>'movie:'+id);
  const shownIds=sample(input,(i*37)%Math.min(input.length,540)).map(c=>c.id);
  const latest=sample(input,i%25);
  const watches=latest.map(({id,movieId},k)=>({
    id,movieId,ageSec:5+110*k,skipped:k%4===1,fraction:[1,.04,.55,.28][k%4]
  }));
  const {movieOrder}=await clients[0].discover({mode:'personal',votes,events:[],eligible});
  const focus=i%6===0?input[rand(input.length)].sourceId:null;
  let excludedIds=[];
  for (let j=0;j<4;j++) {
    const page={limit:[1,9,12,48][(i+j)%4],excludedIds,blockedGroups,shownIds,focus,favoriteGenres:i%2===0};
    const start=Date.now();
    const events=latest.map((c,k)=>({
      jobId:c.sourceId,clipId:c.id.slice(c.id.lastIndexOf(':')+1),at:start-10000*(k+1),
      type:['open','finish','select','download','deselect'][k%5]
    }));
    const result=await Promise.all(clients.map(client=>client.scenes('feed',input,events,preferences,
      {movieOrder,watches,page})));
    same(...result);
    const {items}=result[0];
    for(const c of items) {
      const row=positions.get(c.id);
      assert(!blockedGroups.includes(group(row))&&!excludedIds.includes(c.id)&&!shownIds.includes(c.id));
      if(focus)assert.equal(row.sourceId,focus);
    }
    excludedIds=excludedIds.concat(items.map(c=>c.id));
    if(!result[0].page.hasMore)break;
    if(j===1 && items.length) {
      const next=group(positions.get(items[0].id));
      if(!blockedGroups.includes(next))blockedGroups.push(next);
    }
  }
}
console.log(JSON.stringify({requests,rows,maxAffinityDelta,seed:220721}));
