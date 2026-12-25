import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assess,distribution,summarize} from './evaluation/future-metrics.mjs';

test('one film gets credit once at its actual first position',()=>{
  const row={positive:['b','a'],lower:['c'],votes:[{id:'d'}]};
  const good=assess(row,['a','a','b','c','d','c','d','d','d','d']);
  assert.equal(good.positive10,2);
  assert.equal(good.lower10,1);
  assert.equal(good.firstLike10,1);
  assert.equal(good.inHistory10,5);
  assert.equal(good.distinct10,4);
  assert.equal(good.ndcg10,1.5/(1+1/Math.log2(3)));
  const bad=assess(row,Array(10).fill('d'));
  assert.equal(bad.ndcg10,0);
  const negativeOnly=assess({...row,positive:[]},Array(10).fill('d'));
  assert(!('ndcg10' in negativeOnly));
  const result=summarize([[bad,good],[good,bad],[negativeOnly,negativeOnly]]);
  assert.equal(result.ndcg10.estimates[0].n,2);
  assert.equal(result.lower10.estimates[0].n,3);
  assert.equal(result.ndcg10.vsReference[1].mean,0);
  assert.equal(result.ndcg10.vsReference[1].better,1);
  assert.equal(result.ndcg10.vsReference[1].worse,1);
  assert.throws(()=>assess({...row,positive:['d']},Array(10).fill('d')));
});
test('title coverage and concentration count every served position',()=>{
  assert.deepEqual(distribution([Array(10).fill('a'),Array(10).fill('b')]),{reached:2,top3Share:1,effectiveTitles:2});
});
test('the exposure guard distinguishes rejected items from previously liked titles',()=>{
  const row={positive:['a'],lower:['b'],votes:[{id:'c',weight:1},{id:'d',weight:-1}]};
  const exposure=assess(row,['c','d','c','d','b','a','e','f','g','h','d']);
  assert.equal(exposure.inHistory10,4);
  assert.equal(exposure.rejected10,2);
  assert.equal(exposure.lower10,1);
});
