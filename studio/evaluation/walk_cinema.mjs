// Uses a fresh synthetic session. Only run against an isolated local Studio database.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';

const port=Number(process.argv[2]);
assert(Number.isInteger(port)&&port>3000&&port<65536,'Expected a private QA port');
const directory=JSON.parse(readFileSync(new URL('../library/official-scenes.json',import.meta.url),'utf8'));
const ids=new Set(directory.map(s=>s.movieId));
let cookie='';
async function request(path,body){
  const url='http://127.0.0.1:'+port+'/api/'+path;
  const res=await fetch(url,{headers:{'Content-Type':'application/json',cookie},redirect:'error',
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
  if (res.headers.has('set-cookie')) cookie=res.headers.get('set-cookie').split(';')[0];
  if (res.status!==200) throw Error(path.split('?')[0]+' HTTP '+res.status);
  return res.json();
}
const banned='2571', shown=new Set();
const unrated=process.argv[3]==='--unrated';
const endpoint='feed/cinema?limit=9'+(unrated?'&unrated=1':'');
const favorites=['254726','79132'];
const marked=new Set(unrated?favorites.filter(id=>ids.has(id)):[]);
const begin=await request('feed/cinema?limit=9');
assert.equal(begin.scope.films,ids.size);
assert.equal(begin.page.total,ids.size,'Use a full catalog and fresh test session');
await request('feed/cinema/hide',{id:banned,requestId:randomBytes(16).toString('hex')});
await request('feed/favorites',{ids:favorites});
async function walk(mark){
  const visited=new Set(),denied=new Set(shown);
  let cursor,pages=0,clips=0;
  do {
    const res=await request(endpoint+(cursor?'&cursor='+encodeURIComponent(cursor):''));
    assert.equal(res.scope.hidden,1);
    assert.equal(res.page.total,ids.size-1-denied.size-marked.size);
    assert.equal(res.scope.rated,unrated?marked.size:undefined);
    assert.equal(res.scope.seen,denied.size);
    assert(res.items.length>0);
    for (const [index,movie] of res.items.entries()){
      const {id,display,scenes}=movie;
      assert(ids.has(id)&&id!==banned&&!visited.has(id)&&!denied.has(id)&&!marked.has(id));
      assert(scenes.length>0);
      clips+=scenes.length;
      visited.add(id);
      if(mark && index<2){
        await request('feed/cinema/shown',{display});
        shown.add(id);
      }
    }
    cursor=res.page.nextCursor;
    pages++;
  } while(cursor);
  assert.deepEqual(visited,new Set([...ids].filter(id=>id!==banned&&!denied.has(id)&&!marked.has(id))));
  return {pages,films:visited.size,scenes:clips};
}
const first=await walk(true);
const refresh=await walk(false);
await request('feed/restore',{filmKey:'movie:'+banned});
const after=await request(endpoint);
assert.equal(after.scope.hidden,0);
assert.equal(after.scope.seen,shown.size);
assert.equal(after.page.total,ids.size-shown.size-marked.size);
assert.equal(after.scope.rated,unrated?marked.size:undefined);
console.log(JSON.stringify({all:ids.size,links:directory.length,unrated,skipped:marked.size,first,acknowledged:shown.size,refresh,restored:after.page.total}));
