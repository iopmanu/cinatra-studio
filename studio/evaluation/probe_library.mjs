// Shared, read-only binding of the public library. No user grants or histories.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {candidate,createRanker} from '../ranker.mjs';
import {readManifest} from '../manifest.mjs';

export async function bind(library,demo,hosts,cases){
  const read=path=>JSON.parse(readFileSync(path,'utf8'));
  assert(hosts.length && cases.length);
  const clients=hosts.map(url=>{
    assert.match(url,/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
    return createRanker(url);
  });
  const jobs=[{id:'demo',demo:true},...[...readManifest(read(join(library,'manifest.json'))).values()]
    .filter(j=>!j.studioOnly)];
  const eligible=[...new Set(jobs.filter(j=>j.sourceId).map(j=>j.sourceId))];
  const metadata=new Map(),files=new Map(),clips=new Map();
  const ids=[...new Set([...eligible,...cases.flatMap(r=>r.votes.map(v=>v.id))])];
  for(let i=0;i<ids.length;i+=100)for(const m of await clients[0].lookupMovies(ids.slice(i,i+100)))metadata.set(m.id,m);
  for(const j of jobs)files.set(j.id,read(join(j.id==='demo'?demo:join(library,j.id),'analysis.json')));
  for(const c of clients){
    c.mountLibrary(jobs,id=>files.get(id));
    await c.health();
  }
  for(const j of jobs){
    const m=metadata.get(j.sourceId);
    for(const c of files.get(j.id).clips){
      const row=candidate({...j,source:m?{...m,score:m.sourceScore}:undefined},c,'feed');
      clips.set(row.id,row);
    }
  }
  const input=[...clips.values()];
  return {input,clips,metadata,eligible,clients};
}
