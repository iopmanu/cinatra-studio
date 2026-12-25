#!/bin/sh
# Run from a host that has access to this Compose project. Does not create user events.
set -eu
cd "$(dirname "$0")"
docker compose config --quiet
docker compose ps
if docker compose port ranker 8791 2>/dev/null | grep -q .; then
  echo "Unexpected host port on the private Java service" >&2
  exit 1
fi
docker compose exec -T web node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { access, constants } from 'node:fs/promises';
const { RANK_URL, STUDIO_DIR } = process.env;
const health = await fetch('http://127.0.0.1:3000/api/health', {signal: AbortSignal.timeout(5000)});
assert.equal(health.status, 200);
const info = await health.json();
assert.equal(info.similarScenes, true);
if (info.sceneSearch) {
  const res = await fetch('http://127.0.0.1:3000/api/search', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({query:'Земля с орбиты',episodes:true}), signal: AbortSignal.timeout(20000)
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).mode,'sources');
}
for (const path of ['/', '/app.js', '/find.html','/find.css','/find.js','/release.js', '/feed/cinema.html', '/feed/cinema.js', '/movies/covers.js', '/movies/posters.svg', '/feed/', '/feed/app.js', '/movies/', '/movies/app.js', '/share.js', '/share.css', '/draft.js', '/retime.js', '/draft.css', '/captions.js', '/promo.js', '/promo.css', '/pilot.html', '/pilot.css', '/pilot.js']) {
  const res = await fetch('http://127.0.0.1:3000' + path, {signal: AbortSignal.timeout(5000)});
  assert.equal(res.status, 200, path);
  assert.ok((await res.text()).length > 0, path);
}
await access(STUDIO_DIR, constants.W_OK);
const lexicon = await fetch(RANK_URL + '/v2/brief-lexicon', {signal: AbortSignal.timeout(5000)});
assert.equal(lexicon.status, 200);
const vocabulary = await lexicon.json();
assert.ok(vocabulary.groups?.length && vocabulary.skip?.length);
const catalog = await fetch('http://127.0.0.1:3000/api/movies?limit=2');
assert.equal(catalog.status, 200);
const movies = await catalog.json();
assert.equal(movies.engine, 'cinatra-core/movies-v2');
if (movies.available) {
  assert.equal(movies.items.length, Math.min(movies.catalogSize, 2));
  const check = await fetch('http://127.0.0.1:3000/api/movies?official=1&view=cards&limit=1');
  assert.equal(check.status, 200);
  const subset = await check.json();
  assert.equal(subset.total, movies.officialTotal);
  assert.equal(subset.officialScenes, movies.officialScenes);
  assert.ok(subset.total <= movies.catalogSize && subset.total <= subset.officialScenes);
}
console.log('MovieLens:', movies.available ? movies.catalogSize : 'offline, see SOURCE.md');
if (movies.available && movies.items.length > 1) {
  const id=movies.items[0].id;
  for (const path of ['similar?id='+id, 'saved?ids='+id]) {
    const res=await fetch('http://127.0.0.1:3000/api/movies/'+path);
    assert.equal(res.status, 200);
    const body=await res.json();
    assert.ok(body.items.length);
    if (path.startsWith('similar')) assert.ok(body.items.every(x=>x.id!==id));
    else assert.equal(body.items[0].id,id);
  }
  console.log('Movie neighbours and saved titles OK');
}
const scenes = await fetch('http://127.0.0.1:3000/api/feed');
assert.equal(scenes.status, 200);
const feed = await scenes.json();
assert.ok(Array.isArray(feed.hiddenFilms));
if(movies.available){
  const filtered=await fetch('http://127.0.0.1:3000/api/movies?onlyClips=1');
  assert.equal(filtered.status,200);
  const clips=await filtered.json();
  assert.equal(clips.total,movies.clipsTotal);
  if(clips.total){
    const detail=await fetch('http://127.0.0.1:3000/api/movies/'+clips.items[0].id+'/clips');
    assert.equal(detail.status,200);
    assert.ok((await detail.json()).clips.length);
  }
}
if (feed.clips.length) assert.equal(feed.engine, 'cinatra-core/scenes-v2');
console.log('Scenes:', feed.clips.length);
const upstream=await fetch(RANK_URL+'/health');
assert.equal((await upstream.json()).engines.draft,'cinatra-core/draft-v1');
const common = { quality: 0.5, sourceScore: 0.5, affinity: 0, seen: 0 };
const result = await fetch(RANK_URL + '/rank', {
  method: 'POST', signal: AbortSignal.timeout(5000),
  headers: {'content-type': 'application/json'},
  body: JSON.stringify({mode:'editor', candidates:[
    {...common, id:'a', start:0, end:10, appeal:0.1},
    {...common, id:'b', start:1, end:11, appeal:0.9},
    {...common, id:'c', start:12, end:20, appeal:0.5}
  ]})
});
assert.equal(result.status, 200);
const {items,engine} = await result.json();
assert.deepEqual(items.map(x=>x.id), ['b','c']);
console.log('Node → Java OK:', engine);
JS
docker compose exec -T web python -c 'import analyze; analyze.models(); analyze.clip_model(); assert analyze.cached_topics() is not None; print("CLIP OK")'
docker compose exec -T web ffmpeg -hide_banner -encoders 2>/dev/null | grep -w libx264
