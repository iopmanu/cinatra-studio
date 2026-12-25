// Pairs arrive via stdin only. Evaluate each stack's real discovery + delivery
// order. Unlike the legacy diagnostic, film selection is not frozen.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {candidate,createRanker} from '../ranker.mjs';
import {readManifest} from '../manifest.mjs';

const read=path=>JSON.parse(readFileSync(path,'utf8'));
const [mode,library,demo,...options]=process.argv.slice(2);
const exact=options.includes('--same-replies');
const compare=options.includes('--compare-replies');
const strict=exact||compare||options.includes('--same-groups');
assert(!(exact&&compare));
const short=options.includes('--three-likes');
const hosts=options.filter(arg=>!['--same-groups','--three-likes','--same-replies','--compare-replies'].includes(arg));
assert(['local','official'].includes(mode)&&hosts.length>0);
const source=read(0),rows=Array.isArray(source)?source:source.cases;
const cases=short?rows.map(r=>({...r,votes:r.votes.filter(v=>v.weight>0).slice(0,3)})).filter(r=>r.votes.length===3):rows;
assert(cases.length>0);
const services=hosts.map(host=>{
  assert.match(host,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
  return createRanker(host);
});
const unique=values=>[...new Set(values.filter(Boolean))];
const official=unique(read(new URL('../library/official-scenes.json',import.meta.url)).map(m=>m.movieId));
const jobs=[{id:'demo',demo:true},...[...readManifest(read(join(library,'manifest.json'))).values()].filter(j=>!j.studioOnly)];
const eligible=mode==='local'?unique(jobs.map(j=>j.sourceId)):official;
const metadata=new Map();
const analyses=new Map();
if(strict)assert(mode==='local'&&hosts.length>=2);
let candidates=[],mapping=new Map();
if(mode==='local'){
  for(const job of jobs)analyses.set(job.id,read(join(job.id==='demo'?demo:join(library,job.id),'analysis.json')));
  const ids=unique([...eligible,...cases.flatMap(r=>r.votes.map(v=>v.id))]);
  for(let i=0;i<ids.length;i+=100)for(const m of await services[0].lookupMovies(ids.slice(i,i+100)))metadata.set(m.id,m);
  const load=id=>analyses.get(id);
  for(const service of services){
    service.mountLibrary(jobs,load);
    await service.health();
  }
  for(const job of jobs){
    const m=metadata.get(job.sourceId);
    for(const c of load(job.id).clips){
      const row=candidate({...job,source:m?{...m,score:m.sourceScore}:undefined},c,'feed');
      candidates.push(row);
      mapping.set(row.id,row.movieId);
    }
  }
}

async function order(client,votes,targets){
  if(mode==='official'){
    const ids=[];
    for(let offset=0;offset<eligible.length;offset+=60){
      const page=await client.movies({eligibleIds:eligible,signals:votes,limit:60,offset});
      assert.equal(page.total,eligible.length);
      ids.push(...page.items.map(m=>m.id));
      if(targets&&targets.some(i=>ids.includes(i)))break;
    }
    assert.equal(new Set(ids).size,ids.length);
    return ids;
  }
  const {movieOrder}=await client.discover({mode:'personal',votes,events:[],eligible});
  const preferences=votes.map(v=>({...v,genres:metadata.get(v.id)?.genres??[]}));
  const reply=await client.scenes('feed',candidates,[],preferences,{movieOrder});
  const {items}=reply;
  assert.equal(new Set(items.map(r=>r.id)).size,candidates.length);
  if(strict)return {reply:exact||compare?reply:null,ids:items.map(r=>mapping.get(r.id)),keys:items.map(r=>r.id),picks:items.map(r=>r.exploration?r.id:null)};
  return items.map(r=>mapping.get(r.id));
}
let compared=0,slots=0,swaps=0,pins=0,maxAffinityDelta=0,changedAffinity=0;
const groups=new Map(candidates.map(c=>[c.id,c.movieId?'movie:'+c.movieId:'file:'+(c.groupId||c.sourceId)]));
function check(results){
  if(!strict)return results;
  const [first,...rest]=results;
  for(const row of rest){
    if(compare){
      // Older JVMs traverse sets of labels in random order. Permit only
      // floating-point summation noise in the double affinity, nowhere else.
      row.reply.items.forEach((item,i)=>{
        const expected=first.reply.items[i];
        assert.equal(item.id,expected.id);
        const delta=Math.abs(item.affinity-expected.affinity);
        assert(delta<=1e-12);
        maxAffinityDelta=Math.max(delta,maxAffinityDelta);
        changedAffinity+=Number(delta!==0);
        item.affinity=expected.affinity;
      });
    }
    if(exact||compare)assert.deepEqual(row.reply,first.reply);
    assert.deepEqual(row.picks,first.picks);
    assert.deepEqual(row.keys.map(k=>groups.get(k)),first.keys.map(k=>groups.get(k)));
    assert.deepEqual(new Set(row.keys),new Set(first.keys));
    swaps+=row.keys.filter((k,i)=>first.keys[i]!==k).length;
    slots+=row.keys.length;
    pins+=row.picks.filter(Boolean).length;
    compared++;
  }
  return results.map(r=>r.ids);
}
const cold=check(await Promise.all(services.map(s=>order(s,[]))));
const totals=hosts.map(()=>({correct:0,neutral:0,preferred10:0,other10:0,preferred24:0,other24:0,
  won:0,lost:0,wonVsNeutral:0,lostVsNeutral:0}));
const first=(ids,target)=>ids.includes(target)?ids.indexOf(target):Infinity;
let cursor=0;
async function run(){
  while(cursor<cases.length){
    const {preferred,other,votes}=cases[cursor++];
    assert(preferred!==other&&eligible.includes(preferred)&&eligible.includes(other));
    assert(votes.every(v=>v.id!==preferred&&v.id!==other));
    const results=check(await Promise.all(services.map(s=>order(s,votes,[preferred,other]))));
    let baseline;
    for(let i=0;i<services.length;i++){
      const ids=results[i],a=first(ids,preferred),b=first(ids,other);
      assert(Math.min(a,b)<Infinity&&cold[i].includes(preferred)&&cold[i].includes(other));
      const better=a<b,neutral=cold[i].indexOf(preferred)<cold[i].indexOf(other);
      if(i===0)baseline=better;
      const row=totals[i];
      row.correct+=Number(better);row.neutral+=Number(neutral);
      row.preferred10+=Number(a<10);row.other10+=Number(b<10);
      row.preferred24+=Number(a<24);row.other24+=Number(b<24);
      row.won+=Number(better&&!baseline);row.lost+=Number(!better&&baseline);
      row.wonVsNeutral+=Number(better&&!neutral);row.lostVsNeutral+=Number(!better&&neutral);
    }
  }
}
await Promise.all(Array.from({length:3},run));
console.log(JSON.stringify({mode,profiles:cases.length,eligible:eligible.length,scenes:candidates.length,totals,
  ...(strict?{orderAudit:{includingCold:compared,slots,pins,swaps,...(exact?{exact:true}:compare?{maxAffinityDelta,changedAffinity}:{})}}:{}),...(short?{history:'three-likes'}:{})}));
