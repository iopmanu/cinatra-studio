import test from 'node:test';
import assert from 'node:assert/strict';
import {candidate} from './ranker.mjs';
import {createSceneInputs} from './scene-inputs.mjs';

function setup(){
  const jobs=['a','b'].map(id=>({id,status:'ready',demo:true,sourceId:'7'}));
  const clips=['c01','c02'].map((id,i)=>({id,start:i,end:i+1,quality:.6,appeal:.7}));
  const records=new Map(jobs.map(({id})=>[id,{engine:'v1',clips:structuredClone(clips)}]));
  const films=new Map([['7',{id:'7',sourceScore:.45,genres:['Action']}]]);
  const calls=[];
  const prepare=createSceneInputs(id=>records.get(id),(...args)=>{
    calls.push(args[0].id);
    return candidate(...args);
  });
  const feed=(set=jobs,mode='feed',size=4)=>prepare(set,mode,films,size);
  return {jobs,records,films,feed,calls};
}

test('only the complete mounted library can reuse its assembled lookup and order',()=>{
  const {feed,jobs,calls}=setup();
  const original=feed();
  assert.equal(original,feed([...jobs]));
  assert.ok(Object.isFrozen(original.input)&&original.input.every(Object.isFrozen));
  assert.equal(original.partCounts.get('movie:7'),2);
  const partial=feed([jobs[1]]);
  assert.deepEqual(partial.input.map(row=>row.id),['b:c01','b:c02']);
  assert.equal(partial.partCounts.get('movie:7'),1);
  assert.ok(!partial.mapping.has('a:c01'));
  assert.notEqual(partial,feed([jobs[1]]));
  const reorder=feed(jobs.toReversed());
  assert.equal(reorder.input[0].id,'b:c01');
  assert.deepEqual(calls,['a','a','b','b']);
  assert.equal(feed().input[0].id,'a:c01');
  assert.notEqual(feed(jobs,'editor'),feed());
  assert.notEqual(feed(jobs,'feed',0),feed());
});

test('identity changes in an analysis or movie metadata cannot reuse stale descriptors',()=>{
  const {jobs,records,films,feed,calls}=setup();
  const first=feed();
  records.set('a',structuredClone(records.get('a')));
  records.get('a').clips[0].quality=.9;
  const fresh=feed();
  assert.notEqual(fresh.input[0],first.input[0]);
  assert.equal(fresh.input[0].quality,.9);
  assert.equal(fresh.input[2],first.input[2]);
  films.set('7',{id:'7',sourceScore:.75,genres:['Drama']});
  assert.equal(feed().input[2].sourceScore,.75);
  assert.equal(calls.length,10);
  const renamed={...jobs[0],title:'Restored'};
  assert.equal(feed([renamed,jobs[1]]).mapping.get('a:c01').job.title,renamed.title);
});

test('a publication, mutable job or changed grant cannot borrow or poison the mounted input',()=>{
  const {jobs,feed}=setup();
  const baseline=feed();
  for(const flags of [{demo:false},{shared:true},{private:true},{studioOnly:true},{publication:{}},{allowed:['c02']}]){
    const other=[{...jobs[0],...flags},jobs[1]];
    const a=feed(other),b=feed(other);
    assert.notEqual(a,b);
    assert.notEqual(a.input[0],b.input[0]);
    assert.notEqual(a.input[0],baseline.input[0]);
    assert.equal(a.mapping.has('a:c01'),!flags.allowed);
    assert.equal(baseline,feed());
  }
  const shared={...jobs[0],demo:false,shared:true,allowed:['c02']};
  const before=feed([shared]);
  shared.allowed=['c01'];
  assert.equal(feed([shared]).input[0].id,'a:c01');
  assert.equal(before.input[0].id,'a:c02');
  const hidden=feed([{...jobs[0],status:'processing'}]);
  assert.equal(hidden.input.length,0);
});
