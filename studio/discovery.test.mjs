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
    discover:async ({mode,eligible,examples})=>{
      if(mode==='gallery')return {references:examples.map(e=>e.id)};
      assert.deepEqual(eligible,jobs.filter(j=>j.sourceId&&!hidden.includes(filmKey(j))).map(j=>j.sourceId));
      return {head:{},playable:{},items:[],movieOrder:catalog?['2','1'].filter(id=>eligible.includes(id)):[]};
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
  assert.equal(personal.personalized,false);
  assert.ok(personal.compared);
  assert.deepEqual(personal.clips.map(c=>c.plainRank),[1,2]);
  assert.equal(requests.length,2);
  const neutral=await service.gallery('viewer','1',false);
  assert.ok(neutral.clips.every(c=>!Object.hasOwn(c,'plainRank')));
  assert.equal(requests.length,3);
  for(const r of requests.slice(1)){
    assert.deepEqual(r.context,[]);
    assert.deepEqual(r.preferences,[]);
    assert.deepEqual(r.recent,[]);
  }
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

test('a slow filtered page cannot return a shelf revoked after scene ranking',async()=>{
  const {service,client,revoked,requests}=setup([share]);
  client.movies=async()=>{
    // Let the ranking chain finish before the filtered Java request resolves.
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.length,1);
    revoked.add(share.id);
    return {available:true,items:[{id:'2'}]};
  };
  await assert.rejects(service.catalog('viewer',{mode:'personal',query:'film',offset:0,limit:10}),{status:409});
});

test('withdrawn inputs invalidate discovery before any vectors are sent',async()=>{
  const {service,client,revoked,requests}=setup([share]);
  const discover=client.discover;
  client.discover=async payload=>{
    const result=await discover(payload);
    revoked.add(share.id);
    return result;
  };
  await assert.rejects(service.feed('viewer'),{status:409});
  assert.equal(requests.length,0);
});

test('gallery rechecks grants for references after the final ranking call',async()=>{
  const {service,client,revoked}=setup([demo,share],{manual:[{id:share.sourceId,weight:1}]});
  const rank=client.scenes;
  client.scenes=async(...args)=>{
    const result=await rank(...args);
    if(args[3].length)assert.deepEqual(args[4].context.map(c=>c.id),['submission:c02']);
    else revoked.add(share.id);
    return result;
  };
  await assert.rejects(service.gallery('viewer',demo.sourceId,true),{status:409});
});

test('discovery projects only the events for the currently published subset',async()=>{
  const {service,client}=setup([share],{history:['c01','c02'].map(clipId=>({jobId:share.id,clipId,type:'finish'}))});
  const discover=client.discover;
  client.discover=async payload=>{
    assert.deepEqual(payload.events,[{id:'submission:c02',movieId:'2',type:'finish'}]);
    return discover(payload);
  };
  await service.feed('viewer');
});

test('restricted directory uses the same profile and verifies publication after ranking without unrelated lists',async()=>{
  for(const supported of [true,false]){
    const {service,client,revoked}=setup([demo,share],{hidden:['movie:4'],manual:[{id:'7',weight:1}]});
    const signals=[{id:'7',weight:1,origin:'manual'}];
    client.state=()=>({profileOnly:supported});
    client.discover=async payload=>{
      assert.equal(payload.mode,supported?'profile':'personal');
      assert.deepEqual(payload.votes,[{id:'7',weight:1}]);
      assert.deepEqual(payload.eligible,[]);
      return {items:signals};
    };
    client.lookupMovies=async()=>assert.fail('metadata lookup is unnecessary');
    client.movies=async payload=>{
      assert.deepEqual(payload.signals,signals);
      assert.equal(payload.mode,'personal');
      assert.deepEqual(payload.eligibleIds,['8','9']);
      assert.deepEqual(payload.blockedIds,['4']);
      assert.equal(payload.limit,1);
      return {items:[{id:'9'}],total:2};
    };
    assert.deepEqual(await service.directory('viewer',['8','9'],1),{items:[{id:'9'}],total:2,signals});
    const rank=client.movies;
    client.movies=async payload=>{
      const result=await rank(payload);
      revoked.add(share.id);
      return result;
    };
    await assert.rejects(service.directory('viewer',['8','9'],1),{status:409});
  }
});

test('gallery compares full IDs across files and detects reordered rows even at zero affinity',async()=>{
  const {service,client}=setup([demo,{...demo,id:'part2'}],{manual:[{id:'2',weight:1}]});
  const original=client.scenes;
  client.scenes=async(...args)=>{
    const result=await original(...args);
    if(args[3].length)result.items.push(...result.items.splice(0,2));
    return result;
  };
  const result=await service.gallery('viewer','1',true);
  assert.equal(result.personalized,true);
  assert.deepEqual(result.clips.map(c=>c.plainRank),[3,4,1,2]);
  assert.equal(result.clips[0].jobId,'part2');
});

test('cold gallery ranks once and shows no made-up comparison',async()=>{
  const {service,requests}=setup([demo]);
  const result=await service.gallery('viewer','1',true);
  assert.equal(requests.length,1);
  assert.equal(result.personalized,false);
  assert.ok(result.clips.every(c=>!Object.hasOwn(c,'plainRank')));
});

test('official catalogue returns an accurate local filter count without ranking or serialising the shelf',async()=>{
  for(const mode of ['popular','personal']){
    const hidden=['movie:3'];
    const {service,client,revoked,requests}=setup([demo,share,other,{...demo,id:'part2'},example('blocked','3')],
      {hidden,manual:[{id:'7',weight:1}]});
    const signals=[{id:'7',weight:1,origin:'manual'}];
    client.state=()=>({profileOnly:true});
    client.discover=async payload=>{
      assert.equal(payload.mode,'profile');
      assert.deepEqual(payload.eligible,[]);
      return {items:signals};
    };
    client.movies=async payload=>{
      assert.equal(payload.mode,mode);
      assert.deepEqual(payload.eligibleIds,['2','4']);
      assert.deepEqual(payload.signals,signals);
      assert.equal(payload.offset,1);
      return {items:[{id:'2'}],total:2,available:true};
    };
    const filters={mode,directory:['2','4'],limit:1,offset:1};
    const result=await service.catalog('viewer',filters);
    assert.equal(result.clipsTotal,2);
    assert.deepEqual(result.showcase,[]);
    assert.equal(result.videoRanking,undefined);
    assert.equal(result.profile[0].origin,'manual');
    assert.equal(requests.length,0);
    assert.deepEqual(result.items,[{id:'2'}]);
    const page=client.movies;
    client.movies=async params=>{
      const result=await page(params);
      revoked.add(share.id);
      return result;
    };
    await assert.rejects(service.catalog('viewer',filters),{status:409});
    revoked.clear();
    client.movies=async params=>{
      const result=await page(params);
      hidden.push('movie:2');
      return result;
    };
    await assert.rejects(service.catalog('viewer',filters),{status:409});
  }
});

test('preference search removes manual votes and active hides before slicing, including supplemental titles',async()=>{
  const manual=[{id:'254726',weight:1},{id:'7',weight:-1}];
  const {service,client}=setup([],{hidden:['movie:7','movie:8'],manual});
  client.discover=async()=>({items:manual.map(s=>({...s,origin:'manual'}))});
  const row={id:'2021',title:'Dune',ruTitle:'Дюна',year:1984,genres:['Adventure']};
  client.movies=async payload=>{
    assert.equal(payload.query,'Дюна');
    assert.equal(payload.offset,0);
    assert.equal(payload.limit,6);
    assert.deepEqual(payload.blockedIds,['7','8','254726']);
    assert.equal(payload.eligibleIds,undefined);
    return {items:[{...row,privateField:1}],total:1,catalogSize:3,available:true};
  };
  assert.deepEqual(await service.choices('viewer','Дюна',0,6),
    {items:[row],available:true,total:1,catalogSize:3});
  const rank=client.movies;
  client.movies=async payload=>{
    const result=await rank(payload);
    manual.push({id:'2021',weight:-1});
    return result;
  };
  await assert.rejects(service.choices('viewer','Дюна',0,6),{status:409});
});

function previewSetup({manual=[],hidden=[],jobs=[]}={}) {
  const stub=setup(jobs,{manual,hidden});
  const calls=[];
  stub.client.state=()=>({profileOnly:true});
  stub.client.discover=async payload=>{
    assert.equal(payload.mode,'profile');
    assert.deepEqual(payload.eligible,[]);
    calls.push(payload.votes);
    return {items:payload.votes};
  };
  stub.client.movies=async payload=>{
    assert.equal(payload.limit,10);
    assert.equal(payload.mode,'personal');
    assert.equal(payload.eligibleIds,undefined);
    const ids=payload.signals[0]?.id==='2571'?['2','4','1']:['1','2','3'];
    return {available:true,catalogSize:100,items:ids.map(id=>(
      {id,title:id,year:2000,ruTitle:'Фильм '+id,genres:[],privateToken:'session',score:7}
    ))};
  };
  return {...stub,calls};
}

test('preview predicts the exact SQL insertion order, stops at the profile bound and returns no private fields', async()=>{
  const manual=Array.from({length:320},(_,i)=>({id:String(700+i),weight:i%2?1:-1}));
  const {service,calls,requests}=previewSetup({manual});
  const proposed=[{id:'502',weight:1},{id:'2571',weight:1}];
  const snapshot=structuredClone({manual,proposed});
  const {items,entered}=await service.preview('viewer',proposed);
  assert.deepEqual({manual,proposed},snapshot);
  assert.deepEqual(calls,[manual,[...proposed.toReversed(),...manual.slice(0,318)]]);
  assert.deepEqual(requests,[]);
  assert.equal(entered,1);
  assert.deepEqual(items.map(m=>[m.id,m.previousPosition]),[['2',2],['4',null],['1',1]]);
  assert.deepEqual(items[1],{id:'4',title:'4',year:2000,ruTitle:'Фильм 4',genres:[],previousPosition:null});
});

test('preview rejects selections hidden or already rated before a query',async()=>{
  const {service,calls}=previewSetup({manual:[{id:'1',weight:-1},{id:'2',weight:1}],hidden:['movie:3']});
  for(const id of ['1','2','3'])await assert.rejects(service.preview('viewer',[{id,weight:1}]),{status:409});
  assert.deepEqual(calls,[]);
});

test('preview detects a concurrent rating, hide or loss of permission during either ranking call',async()=>{
  for(const change of ['vote','hide','revoke']){
    const manual=[],hidden=[];
    const {service,client,revoked}=previewSetup({manual,hidden,jobs:[share]});
    const movies=client.movies;
    client.movies=async payload=>{
      const page=await movies(payload);
      if(payload.signals.length){
        if(change==='vote')manual.push({id:'2',weight:-1});
        else if(change==='hide')hidden.push('movie:2');
        else revoked.add(share.id);
      }
      return page;
    };
    await assert.rejects(service.preview('viewer',[{id:'2571',weight:1}]),{status:409},change);
  }
});

test('card-only requests use the correct library, cancel on a hide and never rank the video shelf',async()=>{
  for(const profileOnly of [true,false]){
    const hidden=['movie:3'];
    const {service,client,requests}=setup([demo,share,{...demo,id:'part-2'},example('hidden','3')],{hidden});
    client.state=()=>({profileOnly,queued:1});
    client.discover=async payload=>{
      assert.equal(payload.mode,profileOnly?'profile':'personal');
      assert.deepEqual(payload.eligible,[]);
      return {items:[{id:'8',origin:'manual',weight:1}]};
    };
    const calls=[];
    client.lookupMovies=async ids=>{
      calls.push('lookup');
      assert.deepEqual(ids,['8']);
      return [{id:'8'}];
    };
    client.movies=async options=>{
      assert.deepEqual(options.eligibleIds,['1','2']);
      assert.deepEqual(options.blockedIds,['3']);
      assert.equal(options.offset,1);
      await new Promise(resolve=>setImmediate(resolve));
      calls.push('movies');
      return {available:true,total:2,items:[{id:'2'}]};
    };
    const filters={mode:'personal',onlyClips:true,offset:1,limit:1,cardsOnly:true};
    const page=await service.catalog('viewer',filters);
    assert.deepEqual(calls,['movies','lookup']);
    assert.equal(page.clipsTotal,2);
    assert.deepEqual(page.items,[{id:'2'}]);
    assert.deepEqual(page.profile,[{id:'8',origin:'manual',weight:1}]);
    assert.deepEqual(requests,[]);
    assert(!Object.hasOwn(page,'showcase')&&!Object.hasOwn(page,'videoRanking'));
    const lookup=client.lookupMovies;
    client.lookupMovies=async ids=>{
      hidden.push('movie:2');
      return lookup(ids);
    };
    await assert.rejects(service.catalog('viewer',filters),{status:409});
  }
});

test('when requests are queued the shelf and the page take turns, then grants are checked again',async()=>{
  const {service,client,requests,revoked}=setup([share]);
  client.state=()=>({queued:1});
  client.movies=async()=>{
    assert.equal(requests.length,1);
    revoked.add(share.id);
    return {available:true,items:[{id:'2'}]};
  };
  await assert.rejects(service.catalog('viewer',{mode:'personal',query:'film',offset:0,limit:6}),{status:409});
});

test('queue pressure serializes both stages of the favorites preview',async()=>{
  const {service,client}=previewSetup();
  client.state=()=>({profileOnly:true,queued:7});
  let active=0;
  for(const action of ['discover','movies']){
    const fn=client[action];
    client[action]=async opts=>{
      assert.equal(++active,1);
      await new Promise(resolve=>setImmediate(resolve));
      const result=await fn(opts);
      active--;
      return result;
    };
  }
  const preview=await service.preview('viewer',[{id:'2571',weight:1}]);
  assert.deepEqual(preview.items.map(m=>m.id),['2','4','1']);
});

test('a browsing reference restricts the pool and never becomes a stored signal',async()=>{
  for(const signals of [[],[{id:'7',weight:1,origin:'manual'}]]){
    const {service,client}=setup([demo,share]);
    const calls=[];
    client.discover=async()=>({items:signals});
    client.movies=async payload=>{
      calls.push(payload);
      const ids=payload.signals[0].id==='14'?['2','1','3']:['3','2'];
      return {items:ids.map(id=>({id})),total:3};
    };
    const period={since:2000,until:2009};
    const answer=await service.directory('viewer',['1','2','3','4'],2,period,'14');
    assert.deepEqual(answer.signals,signals);
    assert.deepEqual(calls[0],{...period,signals:[{id:'14',weight:1}],
      eligibleIds:['1','2','3','4'],blockedIds:['14'],limit:32});
    assert.deepEqual(answer.items.map(m=>m.id),signals.length?['3','2']:['2','1']);
    if(signals.length){
      assert.deepEqual(calls[1].signals,signals);
      assert.deepEqual(calls[1].eligibleIds,['2','1','3']);
      assert.equal(calls[1].since,2000);
      assert.equal(calls[1].until,2009);
    }
    assert.equal(calls.length,1+signals.length);
  }
});
