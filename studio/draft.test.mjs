import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareDraft,checkedCues,compileLexicon} from './draft.mjs';
import {createRanker} from './ranker.mjs';

const lexicon=compileLexicon({groups:['сияние aurora','луна луну','дракон крылатое dragon'],skip:['для','the']});
const job={id:'a',duration:20};
const clips=['Луна','Сияние','Крылатое существо','Тема не определена'].map((label,i)=>({
  id:'c0'+(i+1),start:i*5,end:i*5+5,title:'0'+(i+1)+' · '+label,features:{motion:i/5},quality:.6,appeal:.3
}));
const input={targetMs:9000,style:'balanced'};
const draft=patch=>prepareDraft(job,clips,{...input,...patch},lexicon);
const bad=fn=>assert.throws(fn,e=>e.status===400);
const cues=[{startMs:11140,endMs:11600,text:'Новая звезда'}, {startMs:4800,endMs:6000,text:'Город у моря'}];
const good=()=>({engine:'cinatra-core/draft-v1',items:clips.slice(0,3).map(c=>({
  id:'a:'+c.id,inMs:0,outMs:3000,score:.5,reason:'Качество',speechCut:false})),targetMs:9000,durationMs:9000});

test('modern samples keep embeddings but no feed-only fields in the strict JVM draft contract',()=>{
  const sample={...job,demo:true,collection:'modern',groupId:'b',sourceId:'80834'};
  const items=clips.map(c=>({...c,imageEmbedding:Array(512).fill(.5)}));
  const {payload}=prepareDraft(sample,items,input,lexicon);
  for (const row of payload.candidates) {
    assert.equal(row.sourceId,sample.id);
    assert.equal(row.movieId,'80834');
    assert.equal(Buffer.from(row.image,'base64').length,512);
    assert.deepEqual(Object.keys(row).sort(),['appeal','cues','end','genres','id','image','label','motion',
      'movieId','quality','relevance','sourceId','sourceScore','start','text','video']);
  }
});

test('namespaced constraints, motion and fixed Russian and English topics',()=>{
  for(const [query,index] of [['луну',0],['ДРАКОН',2],['Aurora',1],['Dragon',2]]){
    const {payload,describe}=draft({query,locked:['c02'],excluded:['c04']});
    assert.equal(payload.candidates[index].relevance,1);
    assert.equal(payload.candidates[3].motion,.6);
    assert.deepEqual(payload.locked,['a:c02']);
    assert.deepEqual(payload.excluded,['a:c04']);
    assert.equal(describe(good()).items[index].id,clips[index].id);
    assert.equal(describe(good()).matched,true);
  }
});

test('overlapping cue keeps signed offsets on either side without private text',()=>{
  const {payload}=draft({cues,query:'звезда'});
  const [a,b,c]=payload.candidates;
  assert.deepEqual(a.cues,[{inMs:4800,outMs:6000,focus:false}]);
  assert.deepEqual(b.cues,[{inMs:-200,outMs:1000,focus:false}]);
  assert.deepEqual(c.cues,[{inMs:1140,outMs:1600,focus:true}]);
  assert.doesNotMatch(JSON.stringify(payload),/звезда|моря|Новая/);
  assert.equal(c.relevance,1);
});

test("caption word endings match conservatively",()=>{
  const line={...cues[0],text:"Красивые долины"};
  assert.equal(draft({query:"красивую долину",cues:[line]}).payload.candidates[2].relevance,1);
});

test('Vosk margins only change timing, never transcript or display range',()=>{
  const {payload,describe}=draft({cues,autoSpeech:true,query:'звезда'});
  assert.deepEqual(payload.candidates[2].cues,[{inMs:890,outMs:1850,focus:true}]);
  const answer=good();
  assert.equal(describe(answer).items[2].match,'Новая звезда');
  answer.items[2].inMs=1700;
  assert.equal(describe(answer).items[2].excerpt,'');
  assert.equal(describe(answer).matched,false);
  assert.equal(cues[0].startMs,11140);
});

test('no match in an omitted phrase, unknown topic or unrelated substring',()=>{
  for(const query of ['город','лунатик','тема','бездорожье']){
    const {describe}=draft({query,cues:cues.slice(1)});
    const result=good();
    result.items[1].inMs=1000;
    assert.equal(describe(result).matched,false);
    assert.match(describe(result).warning,/нет совпадений/);
  }
  assert.match(draft({query:'полярное сияние'}).describe(good()).warning,/частичные/);
  assert.match(draft({targetMs:60000}).describe(good()).warning,/короче/);
});

test('rejects invalid briefs and conflicting scene choices',()=>{
  for(const patch of [{style:'fast'},{targetMs:2999},{targetMs:'9000'},{targetMs:60001},{targetMs:5000.5},
    {locked:['c02','c02']},{locked:['c01'],excluded:['c01']},{locked:['c00']},{excluded:['c02','c01']},
    {query:'a'.repeat(121)},{locked:null},{query:[]},{autoSpeech:1}])bad(()=>draft(patch));
  bad(()=>prepareDraft(job,clips.slice(0,2),input,lexicon));
});

test('rejects malformed, oversized and out-of-bounds captions',()=>{
  for(const cue of [null,{}, {startMs:-1},{endMs:20001},{endMs:11139},{text:' '},{startMs:1.1},
    {text:'x'.repeat(301)}])bad(()=>checkedCues([cue&&Object.keys(cue).length?{...cues[0],...cue}:cue],20000));
  bad(()=>draft({cues:Array(501).fill(cues[0])}));
  bad(()=>draft({cues:Array(500).fill({...cues[0],text:'я'.repeat(300)})}));
});

test('ranker rejects invalid duration, duplicate, foreign, unordered or ignored constraints',async()=>{
  const {payload}=draft({locked:['c02'],excluded:['c04']});
  const call=edit=>createRanker('http://ranker',async(url,{body})=>{
    assert.equal(url,'http://ranker/v2/draft');
    assert.deepEqual(JSON.parse(body),payload);
    const r=good();
    edit(r,r.items);
    return Response.json(r);
  }).draft(payload);
  assert.deepEqual(await call(()=>{}),good());
  for(const edit of [r=>r.durationMs++,r=>r.engine='old',(_,a)=>a.reverse(),(_,a)=>a[1].id='a:c01',
    (_,a)=>a[1].id='other:c02',(_,a)=>a[1].id='a:c04',(_,a)=>a[0].outMs=5001,
    (_,a)=>a[0].score=1.1,(_,a)=>a.pop()])await assert.rejects(call(edit),{status:503});
});

test('shared lexicon uses a bodyless GET, retries after failure and coalesces requests',async()=>{
  let calls=0;
  const value={groups:['луна moon'],skip:['the']};
  const client=createRanker('http://ranker',async(url,options)=>{
    assert.equal(url,'http://ranker/v2/brief-lexicon');
    assert.equal(options.method,'GET');
    assert.equal(options.body,undefined);
    return Response.json(++calls===1?{}:value);
  });
  await assert.rejects(client.lexicon());
  const results=await Promise.all([client.lexicon(),client.lexicon()]);
  assert.deepEqual(results,[value,value]);
  assert.equal(calls,2);
});

test('new analyses supply only raw review measurements to the core',()=>{
  const measurements={sustainedMotion:.5,semanticChange:.1,textureCoverage:1,clipSimilarity:.3,topicSupport:1,audioDb:null};
  const current=clips.map(c=>({...c,features:{...c.features,...measurements,privateNote:'private'}}));
  const {payload}=prepareDraft(job,current,input,lexicon);
  assert.deepEqual(payload.candidates[0].review,measurements);
  assert.ok(!('appeal' in payload.candidates[0]));
  assert.equal(draft({}).payload.candidates[0].appeal,.3);
});
