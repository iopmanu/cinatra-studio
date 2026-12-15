import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDiscovery} from './discovery.mjs';
import {createRanker} from './ranker.mjs';
import {filmKey} from './visibility.mjs';

const example=(id,sourceId=null)=>({id,sourceId,title:id,demo:true,status:'ready'});
const demo=example('animation','1');
const share={...example('submission','2'),demo:false,allowed:['c02'],shared:true};
const other=example('standalone');
const clips=['c01','c02'].map((id,i)=>({id,start:5*i,end:5*i+5,quality:.7,appeal:.6}));
function setup(jobs,{history=[],manual=[],hidden=[],catalog=true}={}){
  const requests=[],revoked=new Set();
  const visibility={library:()=>jobs,current:j=>!revoked.has(j.id),hidden:()=>hidden.map(filmKey=>({filmKey})),
    listJobs:()=>jobs.filter(j=>j.demo)};
  const client={
    lookupMovies:async ids=>catalog?ids.filter(Boolean).map(id=>({id,genres:[],sourceScore:.5})):[],
    movies:async ({eligibleIds,offset=0,limit=60})=>{
      const ids=catalog?(eligibleIds??['2','3']):[];
      return {available:catalog,items:ids.slice(offset,offset+limit).map(id=>({id})),total:ids.length};
    },
    scenes:async (mode,input,recent,preferences,options)=>{
      requests.push({mode,input,recent,preferences,...options});
      const keys=new Set(input.map(c=>filmKey(jobs.find(j=>j.id===c.sourceId))));
      return {items:input.map(c=>({id:c.id,score:.5})),slate:{sources:[...keys].map(key=>({key,reason:'test'}))}};
    }
  };
  const service=createDiscovery({client,visibility,history:()=>history,manual:()=>manual,load:()=>({clips})});
  return {service,client,requests,revoked};
}

test('global head and playable-only lane intersect on IDs, standalone video survives',async()=>{
  const {service,requests}=setup([demo,other,share]);
  const result=await service.feed('viewer');
  assert.deepEqual(requests[0].movieOrder,['2','1']);
  assert.equal(result.clips.length,5);
  assert.deepEqual(result.clips.filter(c=>c.jobId==='submission').map(c=>c.id),['c02']);
  assert.ok(result.clips.some(c=>c.jobId==='standalone'));
});
test('no catalog still yields local video and no hidden candidates',async()=>{
  const {service,requests}=setup([demo,other],{catalog:false,hidden:['movie:1']});
  assert.deepEqual((await service.feed('viewer')).clips.map(c=>c.jobId),['standalone','standalone']);
  assert.deepEqual(requests[0].movieOrder,[]);
  assert.ok(requests[0].input.every(c=>c.sourceId==='standalone'));
});
test('revocation during ranking prevents server from delivering a stale result',async()=>{
  const {service,client,revoked}=setup([share]);
  const rank=client.scenes;
  client.scenes=async(...args)=>{const result=await rank(...args);revoked.add(share.id);return result};
  await assert.rejects(service.feed('viewer'),{status:409});
});
test('cross-film context is limited to accessible media and excluded in neutral mode',async()=>{
  const {service,requests}=setup([demo,share],{history:[{jobId:share.id,clipId:'c01',type:'finish'}],
    manual:[{id:'2',weight:1}]});
  const personal=await service.gallery('viewer','1',true);
  assert.ok(personal.clips.every(c=>c.jobId===demo.id));
  assert.deepEqual(requests[0].context.map(c=>c.id),['submission:c02']);
  await service.gallery('viewer','1',false);
  assert.deepEqual(requests[1].context,[]);
  assert.deepEqual(requests[1].preferences,[]);
  assert.deepEqual(requests[1].recent,[]);
});
test('context scene IDs can influence ranking but are never valid outputs',async()=>{
  const ref={id:'b:c02'};
  const client=createRanker('http://test',async(url,{body})=>{
    const data=JSON.parse(body);
    assert.equal(data.events.length,1);
    return Response.json({engine:'cinatra-core/scenes-v2',
      items:[{id:ref.id,score:.5,seen:0,affinity:0,reason:'test',selected:false,disliked:false}],
      slate:{sources:[],selected:0,finalists:0,shortlist:0}});
  });
  await assert.rejects(client.scenes('feed',[{id:'a:c01'}],[{jobId:'b',clipId:'c02',at:1,type:'finish'}],
    [],{context:[ref],movieOrder:[]}),{status:503});
});
