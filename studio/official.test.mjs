import test from 'node:test';
import assert from 'node:assert/strict';
import {indexReleases} from './official.mjs';
import {readFileSync} from 'node:fs';
const rows=JSON.parse(readFileSync(new URL('./library/official-scenes.json',import.meta.url)));
test('official references are distinct, separately counted and never imply local playback',()=>{
  const index=indexReleases(rows);
  assert(index.get('2571').length && index.get('109487').length);
  assert(!index.eligible([{filmKey:'movie:2571'}]).includes('2571'));
  assert(index.eligible([]).includes('2571'));
  const movie={id:'2571'};
  const page=index.annotate({items:[movie],clipsTotal:0});
  assert.equal(page.clipsTotal,0);
  assert.equal(page.officialScenes,rows.length);
  assert.equal(page.items[0].officialCount,index.get('2571').length);
  assert.equal(movie.officialPreview,undefined);
});
test('reject arbitrary targets and duplicate sources',()=>{
  assert.throws(()=>indexReleases([{...rows[0],videoId:'//test.site'}]));
  assert.throws(()=>indexReleases([rows[0],rows[0]]));
});
