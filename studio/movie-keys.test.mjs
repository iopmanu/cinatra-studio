import test from 'node:test';
import assert from 'node:assert/strict';
import {createMovieKeys} from './movie-keys.mjs';
import {createRanker} from './ranker.mjs';

test('keys prefer a published member, preserve unrelated groups and combine history newest first',()=>{
  const keys=createMovieKeys({'4':'Published'});
  const rows=[['1','2'],['3','4','5']];
  keys.install(rows,3);
  rows[0].pop();
  assert.deepEqual(keys.members('2'),['1','2']);
  assert.throws(()=>keys.members('2').pop());
  assert.equal(keys.id('3'),'4');
  assert.equal(keys.id('2'),'1');
  assert.equal(keys.id('8'),'8');
  assert.equal(keys.film('file:2'),'file:2');
  assert.equal(keys.film('movie:3'),'movie:4');
  assert.deepEqual(keys.films('file:3'),['file:3']);
  assert.deepEqual(keys.films('movie:5'),['movie:3','movie:4','movie:5']);
  assert.deepEqual(keys.recent([{id:'3',weight:-1},{id:'8',weight:1},{id:'4',weight:1}]),
    [{id:'4',weight:-1},{id:'8',weight:1}]);
});

test('ambiguous, overlapping, incomplete or malformed updates never overwrite a working index',()=>{
  const keys=createMovieKeys({'1':'a','2':'b'});
  keys.install([['8','9']],1);
  for(const [groups,count] of [
    [[['1','2']],1],[[['8','7'],['8','9']],2],[[['8','9']],2],[[['8','9']],0],
    [[['0','2']],1],[[['1','x']],1],[[[1,'3']],1],[[['1']],1],[null,1]
  ]){
    assert.throws(()=>keys.install(groups,count));
    assert.equal(keys.id('9'),'8');
  }
  keys.install([],0);
  assert.equal(keys.id('9'),'9');
});

test('load public aliases once per revision, recover after an incomplete response, handle downgrade',async()=>{
  const engines={movies:'cinatra-core/movies-v2',clips:'cinatra-core/scenes-v2',draft:'cinatra-core/draft-v1',
    discovery:'cinatra-core/discovery-v1',briefLexicon:'cinatra-core/brief-lexicon-v1'};
  const keys=createMovieKeys();
  let revision=11,calls=0;
  const client=createRanker('http://test',async(url,opts)=>{
    if(url.endsWith('/health'))return Response.json({ok:true,engines,
      movies:revision?{catalogSize:3,sourceRows:4,aliasRevision:revision}:{}});
    assert.ok(url.endsWith('/v2/movies/aliases'));
    assert.equal(opts.method,'GET');
    calls++;
    return Response.json(calls===1?[]:revision===11?[['1','3']]:[['2','3']]);
  },keys);
  assert.equal((await client.health()).ready,false);
  assert.equal(keys.id('3'),'3');
  assert.ok((await Promise.all([client.health(),client.health()])).every(h=>h.ready));
  assert.equal(keys.id('3'),'1');
  assert.equal(calls,2);
  assert.ok((await client.health()).ready);
  assert.equal(calls,2);
  revision=12;
  assert.ok((await client.health()).ready);
  assert.equal(keys.id('3'),'2');
  revision=0;
  assert.ok((await client.health()).ready);
  assert.equal(keys.id('3'),'3');
  assert.equal(calls,3);
});
