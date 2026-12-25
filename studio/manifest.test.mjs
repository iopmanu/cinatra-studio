import assert from 'node:assert/strict';
import test from 'node:test';
import {readManifest} from './manifest.mjs';

const film={id:'test',sourceId:'100',title:'Film',credit:'Author',url:'https://example.org/movie'};

test('full library allows 145 film folders and preserves distinct sources of the same movie',()=>{
  const entries=Array.from({length:145},(_,i)=>({...film,id:'film-'+i,sourceId:i+1}));
  entries[144].sourceId='1';
  const manifest=readManifest(entries);
  assert.equal(manifest.size,145);
  assert.equal(manifest.get('film-0').sourceId,'1');
  assert.equal(manifest.get('film-144').sourceId,'1');
  assert.throws(()=>readManifest([...entries,film]),/Bad sample manifest/);
});

test('malformed metadata cannot create a public sample',()=>{
  assert.throws(()=>readManifest({}),/Bad sample manifest/);
  for(const change of [{id:'../other'},{id:'demo'},{id:['test']},{sourceId:['1']},
    {title:' '},{credit:1},{description:[]},{studioOnly:'true'},
    {url:'https://'},{url:'http://example.org/'},{url:'https://user@example.org/'}]){
    assert.throws(()=>readManifest([{...film,...change}]),/Invalid film manifest entry/);
  }
  assert.throws(()=>readManifest([film,film]),/Invalid film manifest entry/);
  assert.throws(()=>readManifest([null]),/Invalid film manifest entry/);
});
