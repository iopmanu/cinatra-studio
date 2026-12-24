import assert from 'node:assert/strict';
import test from 'node:test';
import {session} from './session.mjs';

function read(headers={},method='GET'){
  const out={};
  const owner=session({headers,method},{setHeader:(k,v)=>{out[k]=v}});
  const cookie=out['set-cookie']?.split(';')[0];
  return {owner,cookie,tag:out['x-feed-profile'],options:out['set-cookie']};
}

test('first-party cookies remain HttpOnly and renew for the full hide duration on writes',()=>{
  const primary=read();
  assert.match(primary.options,/^cinatra=[0-9a-f]{48}; HttpOnly; Path=\/; Max-Age=604800; SameSite=Lax$/);
  const req={cookie:primary.cookie,'x-feed-profile':'current','x-forwarded-proto':'https'};
  const client=read(req);
  assert.equal(client.owner,primary.owner);
  assert.match(client.tag,/^[0-9a-f]{24}$/);
  assert.notEqual(client.tag,client.owner.slice(0,24));
  const write=read({...req,'x-feed-profile':client.tag},'POST');
  assert.equal(write.cookie,primary.cookie);
  assert.match(write.options,/SameSite=Lax; Secure$/);
  assert.throws(()=>read({'x-feed-profile':client.tag},'POST'),{status:409});
  assert.throws(()=>read({...req,cookie:read().cookie,'x-feed-profile':client.tag},'POST'),{status:409});
  assert.throws(()=>read({'x-feed-profile':'current'}),{status:428});
});

test('an embedded frame has a separate secure partition without exposing a bearer to JavaScript',()=>{
  const frame=read({'sec-fetch-dest':'iframe','x-forwarded-proto':'https'});
  assert.match(frame.options,/^__Host-cinatra-frame=[a-f0-9]{48}; HttpOnly; Path=\/; Max-Age=604800; SameSite=None; Secure; Partitioned$/);
  const next=read({cookie:frame.cookie,'x-feed-profile':'current'},'POST');
  assert.equal(next.owner,frame.owner);
  assert.equal(next.cookie,frame.cookie);
  const direct=read();
  assert.equal(read({cookie:direct.cookie+'; '+frame.cookie}).owner,direct.owner);
  assert.throws(()=>read({'x-feed-profile':'current','x-feed-embed':'1'}),{status:428});
});
