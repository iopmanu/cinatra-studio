import test from 'node:test';
import assert from 'node:assert/strict';
import { candidatesFor, recentSignals } from './personalize.mjs';

const clip=(id,v)=>({id,start:0,end:4,appeal:0.6,quality:0.7,imageEmbedding:v,videoEmbedding:v,textEmbedding:v});
const scene=clip('A',[1,0]), near=clip('B',[1,0]), far=clip('C',[0,1]);
const job={id:'film',source:{id:'7',genres:['Drama'],score:.72}};
const ev={at:1,jobId:'film',clip:scene,type:'finish',source:job.source};

test('A finish is not a second view and intentional replays do not amplify affinity',()=>{
  const events=types=>recentSignals(types.map(type=>({...ev,clipId:scene.id,type})));
  const run=types=>candidatesFor(job,[scene,near],events(types),1);
  const once=run(['finish','open']), three=run(['open','finish','open','finish','open']);
  assert.equal(once[0].seen,1);
  assert.equal(three[0].seen,3);
  assert.equal(three[1].affinity,once[1].affinity);
  assert.deepEqual(events(['deselect','select']).map(e=>e.type),['deselect']);
});

test('No history, no metadata gives neutral features',()=>{
  const c=candidatesFor({id:'new'},[scene],[])[0];
  assert.equal(c.affinity,0); assert.equal(c.sourceScore,.5); assert.equal(c.seen,0);
});
test('The same ID in another upload is a separate observation',()=>{
  const [same,n,f]=candidatesFor(job,[scene,near,far],[ev],1);
  assert.equal(same.seen,1); assert.equal(same.affinity,0); assert.ok(n.affinity>f.affinity);
  const other=candidatesFor({...job,id:'other'},[scene],[ev],1)[0];
  assert.equal(other.seen,0); assert.ok(other.affinity>0); assert.equal(other.sourceScore,.72);
});
test('Opt-out signal lowers similarity; repeated positives decay with age',()=>{
  const score=(type,time)=>candidatesFor(job,[near],[{...ev,type}],time)[0].affinity;
  assert.ok(score('deselect',1)<0);
  assert.ok(score('open',1)<score('finish',1));
  assert.ok(score('finish',1)>score('finish',1+7*86400000));
});
test('Different films can share genre evidence without overlapping scenes',()=>{
  const compare=genres=>candidatesFor({id:'new',source:{id:'123',genres}},[far],[ev],1)[0];
  assert.ok(compare(['Drama']).affinity > compare(['Sci-Fi']).affinity);
});
