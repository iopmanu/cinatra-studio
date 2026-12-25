// Read-only: compares the same public fixtures against one or more local ranking services.
// Usage: node evaluation/scene_profiles.mjs SHOWCASE DEMO http://127.0.0.1:8833 ...
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {candidate,createRanker} from '../ranker.mjs';

const [library,demo,...instances]=process.argv.slice(2);
if(!library || !demo || !instances.length)throw Error('Supply SHOWCASE DEMO RANK_URL [RANK_URL ...]');
const read=(path)=>JSON.parse(readFileSync(path,'utf8'));
const jobs=[{id:'demo'},...read(join(library,'manifest.json')).filter(m=>!m.studioOnly)].map(j=>({...j,demo:true}));
const videos=jobs.map(j=>[j,read(join(j.id==='demo'?demo:join(library,j.id),'analysis.json')).clips]);
const eligible=[...new Set(jobs.flatMap(j=>j.sourceId?[j.sourceId]:[]))];
const profiles={
  Horror:['1997','1258','1219'], Animation:['1','588','364'], Comedy:['588','34','356'],
  Adventure:['260','1196','1198'], Drama:['318','858','527'], Romance:['356','1721','912'],
  'Sci-Fi':['2571','260','1214'], Thriller:['50','593','47'], Crime:['50','858','296'],
  Western:['1266','3681','1209']
};
const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
for(const host of instances){
  assert.match(host,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
  const ranker=createRanker(host);
  const meta=await ranker.lookupMovies([...eligible,...Object.values(profiles).flat()]);
  const films=new Map(meta.map(m=>[m.id,m]));
  const input=videos.flatMap(([j,clips])=>{
    const m=films.get(j.sourceId);
    return clips.map(c=>candidate({...j,source:m?{...m,score:m.sourceScore}:undefined},c,'feed'));
  });
  const lookup=new Map(input.map(c=>[c.id,c]));
  const cases={};
  for(const [genre,seeds] of Object.entries({cold:[],...profiles})){
    const votes=seeds.map(id=>({id,weight:1}));
    const preferences=votes.map(v=>({...v,genres:films.get(v.id).genres}));
    const {movieOrder}=await ranker.discover({mode:'personal',votes,events:[],eligible});
    const {items}=await ranker.scenes('feed',input,[],preferences,{movieOrder});
    const group=i=>lookup.get(i.id).movieId||lookup.get(i.id).groupId||lookup.get(i.id).sourceId;
    const hit=i=>lookup.get(i.id).genres.includes(genre);
    const distinct=n=>new Set(items.slice(0,n).map(group)).size;
    const count=items.slice(0,10).filter(hit).length;
    assert.equal(new Set(items.map(i=>i.id)).size,items.length);
    assert.equal(distinct(10),Math.min(10,new Set(items.map(group)).size));
    const genres=new Set(items.slice(0,10).flatMap(i=>lookup.get(i.id).genres));
    const opening=items.slice(0,10).map(i=>lookup.get(i.id));
    const modern10=opening.filter(c=>c.collection==='modern').length;
    const orderDigest=createHash('sha256').update(JSON.stringify(items.map(i=>i.id))).digest('hex');
    cases[genre]={hits10:count,genres10:genres.size,sources30:distinct(30),sources60:distinct(60),
      modern10,lead:opening[0].sourceId,leadQuality:opening[0].quality,orderDigest,
      possible:Math.min(10,new Set(items.filter(hit).map(group)).size),first:items.slice(0,10).map(group)};
  }
  const rows=Object.entries(cases).filter(([g,r])=>g!=='cold'&&r.possible).map(([,r])=>r);
  const avg=key=>Number(mean(rows.map(r=>r[key])).toFixed(3));
  console.log(JSON.stringify({host,scenes:input.length,works:new Set(input.map(c=>c.movieId||c.groupId||c.sourceId)).size,profiles:rows.length,
    hits10:avg('hits10'),genres10:avg('genres10'),sources30:avg('sources30'),sources60:avg('sources60'),cases}));
}
