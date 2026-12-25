// Compare two isolated Studio builds using the SAME ranker and library.
// The script creates synthetic sessions on both. Never point it at a shared instance.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';

const ports=process.argv.slice(2).map(Number);
assert.equal(new Set(ports).size,2);
assert.equal(ports.length,2);
assert(ports.every(n=>Number.isInteger(n)&&n>3000&&n<65536));
function session(port){
  let cookie='';
  return async (path,body)=>{
    const init={signal:AbortSignal.timeout(30000),headers:{cookie}};
    if(body){
      init.headers['content-type']='application/json';
      init.method='POST';
      init.body=JSON.stringify(body);
    }
    const r=await fetch('http://127.0.0.1:'+port+'/api/'+path,init);
    if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
    assert.equal(r.status,200,path);
    const text=await r.text();
    return {bytes:Buffer.byteLength(text),data:JSON.parse(text)};
  };
}
const filmIds=['2571','260','318','1','589','34','480','593','1196','527','588','47','1198','50','293','296','912','457','364','1258','356','592','1214','32'];
let pages=0,films=0,oldBytes=0,newBytes=0;
for(let n=0;n<12;n++){
  const clients=ports.map(session);
  const both=(route,body)=>Promise.all(clients.map(c=>c(route,body)));
  for(let k=0;k<[0,1,5,20][n%4];k++){
    await both('movies/signals',{id:filmIds[(n+k)%filmIds.length],weight:k%4===3?-1:1});
  }
  if(n%3===2)await both('feed/cinema/hide',{id:'2571',requestId:randomBytes(16).toString('hex')});
  for(const mode of ['personal','popular']){
    for(const suffix of ['','&offset=24','&offset=240','&q=Matrix','&genre=Action','&channel=popular']){
      const path='movies?official=1&limit=24&mode='+mode+suffix;
      const [before,after]=await both(path);
      const {showcase,videoRanking,...left}=before.data;
      const {showcase:slate,videoRanking:unused,...right}=after.data;
      assert.equal(unused,undefined);
      assert.deepEqual(slate,[]);
      assert.deepEqual(right,left,'Unexpected difference on '+path+' profile '+n);
      if(n%3===2)assert(right.items.every(m=>m.id!=='2571'));
      pages++;
      films+=right.items.length;
      oldBytes+=before.bytes;
      newBytes+=after.bytes;
    }
  }
  const [left,right]=await both('movies/968/clips');
  assert(left.data.clips.length&&left.data.official.length);
  assert.deepEqual(right.data,left.data);
}
console.log(JSON.stringify({pages,films,oldBytes,newBytes}));
