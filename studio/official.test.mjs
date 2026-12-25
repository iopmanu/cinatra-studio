import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {indexReleases} from './official.mjs';
import {readFileSync} from 'node:fs';
const rows=JSON.parse(readFileSync(new URL('./library/official-scenes.json',import.meta.url)));
test('official references are distinct, separately counted and never imply local playback',()=>{
  const index=indexReleases(rows);
  assert(index.get('2571').length && index.get('109487').length);
  assert(!index.eligible([{filmKey:'movie:2571'}]).includes('2571'));
  assert(index.eligible([]).includes('2571'));
  const movie={id:'2571'};
  const page=index.annotate({items:[movie],clipsTotal:0});
  assert.equal(page.clipsTotal,0);
  assert.equal(page.officialScenes,rows.length);
  assert.equal(page.items[0].officialCount,index.get('2571').length);
  assert.equal(movie.officialPreview,undefined);
});
test('reject arbitrary targets and duplicate sources',()=>{
  assert.throws(()=>indexReleases([{...rows[0],videoId:'//test.site'}]));
  assert.throws(()=>indexReleases([rows[0],rows[0]]));
});

function fixture(sizes=[2,3,1]){
  const list=sizes.flatMap((size,i)=>Array.from({length:size},(_,j)=>({
    ...rows[0],movieId:String(1+i),videoId:String((1+i)*1000+j).padStart(11,'x')
  })));
  const index={version:1,prototypes:{Action:[1,0]},
    source:createHash('sha256').update(JSON.stringify(list)).digest('hex'),
    entries:Object.fromEntries(list.map(({videoId},i)=>[videoId,[30+i,'Scene '+i,[i,1]]]))};
  return {list,index};
}
const positive=[{id:'2571',weight:1,at:378},{id:'1',weight:-1}];
test('profile order never moves a descriptor to another movie or viewer',async()=>{
  const {list,index}=fixture();
  const calls=[];
  const releases=indexReleases(list,index,async input=>{
    calls.push(input);
    return input.rows.map(row=>row.id).reverse();
  },{[list[0].videoId]:'Сцена'});
  const ids=['1','2','3','4'];
  const original=await releases.order(ids,[]);
  await releases.order(ids,[positive[1]]);
  assert.equal(calls.length,0);
  const ranked=await releases.order(ids,positive);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].votes,[{id:'2571',weight:1},{id:'1',weight:-1}]);
  assert.equal(calls[0].rows.length,5);
  assert.equal(ranked.get('1')[1].name,'Сцена');
  assert.equal(ranked.get('1')[1].seconds,30);
  assert.deepEqual(ranked.get('4'),[]);
  for(const id of ids){
    assert.deepEqual(ranked.get(id).map(e=>e.videoId),original.get(id).map(e=>e.videoId).reverse());
    assert.ok(original.get(id).every(e=>!('plainRank'in e)&&!('vector'in e)));
    assert.ok(ranked.get(id).every((e,i,values)=>!('vector'in e)
      &&(values.length===1?!('plainRank'in e):e.plainRank===values.length-i)));
    assert.deepEqual(releases.get(id),original.get(id));
  }
});
test('no partial ranking across batches, rollouts, timeouts or missing descriptions',async()=>{
  const {list,index}=fixture([120,8,4,2]);
  index.entries[list.at(-1).videoId].pop();
  const ids=['1','2','3','4'];
  const batches=[];
  const releases=indexReleases(list,index,async ({rows})=>{
    batches.push(rows.length);
    if(batches.length===1)throw Object.assign(new Error('offline'),{status:503});
    return rows.map(r=>r.id).reverse();
  });
  const ordered=await releases.order(ids,positive);
  assert.deepEqual(batches,[128,4]);
  for(const id of ['1','2','4'])assert.deepEqual(ordered.get(id),releases.get(id));
  assert.equal(ordered.get('3')[0].plainRank,4);
  assert.deepEqual(await indexReleases(list,index,async()=>null).order(ids,positive),await releases.order(ids,[]));
});
test('misaligned input, extra rows, omissions and duplicates are caught',async()=>{
  const {list,index}=fixture();
  assert.throws(()=>indexReleases(list.slice().reverse(),index));
  assert.throws(()=>indexReleases(list,index,null,{unknown:'Сцена'}));
  for(const bad of [[],[list[0].videoId,list[0].videoId],[list[1].videoId,'unknown']])
    await assert.rejects(indexReleases(list,index,async()=>bad).order(['1'],positive),/scene descriptor/);
  index.entries[list[0].videoId][2]=[0,0];
  assert.throws(()=>indexReleases(list,index));
});

test('allowlisted publisher links cannot become custom URLs, YouTube images or mixed identifiers',async ()=>{
  const {releaseLink,siteName,thumbnail,validRelease,platform}=await import('./web/release.js');
  const rt={movieId:'225173',site:'rt',slug:'soul',videoId:'MMIMRS_fCAr_',title:'Soul: Movie Clip - Joe Teaches Class',studio:'Rotten Tomatoes'};
  const doc=indexReleases([rt]);
  const [scene]=doc.get(rt.movieId);
  assert.equal(releaseLink(scene),'https://www.rottentomatoes.com/m/soul/videos/MMIMRS_fCAr_');
  assert.equal(siteName(scene),'Rotten Tomatoes');
  const [movie]=doc.annotate({items:[{id:rt.movieId}]}).items;
  assert.equal(movie.officialCount,1);
  assert.equal(movie.officialPlatform,'Rotten Tomatoes');
  assert.equal(movie.officialPreview,undefined);
  assert.equal(thumbnail(rt.videoId),null);
  assert.equal(thumbnail('//bad'),null);
  assert.match(thumbnail(rows[0].videoId),/^https:\/\/i\.ytimg\.com\/vi\//);
  assert.equal(platform([scene,rows[0]]),'');
  assert.equal(releaseLink(rows[0]),'https://www.youtube.com/watch?v='+rows[0].videoId);
  const bad=[
    {...rt,slug:'../unsafe'}, {...rt,site:'other'}, {...rt,videoId:rows[0].videoId},
    {...rt,videoId:'MMIMRS_fCAr/'},{...rt,slug:'soul?redirect=x'},{...rt,slug:42},
    {...rt,site:undefined},{...rows[0],slug:'soul'},{...rows[0],videoId:rt.videoId}
  ];
  for(const row of bad){
    assert.equal(validRelease(row),false);
    assert.throws(()=>releaseLink(row));
    assert.throws(()=>indexReleases([row]));
  }
});

test('annotate publisher names only for the linked release without changing MovieLens fields',()=>{
  const published=JSON.parse(readFileSync(new URL('./library/official/publisher-names.json',import.meta.url)));
  const index=indexReleases(rows,null,null,{},id=>id==='alias'?'122926':id,new Set(),published);
  const items=Object.entries(published).map(([id,{catalog,year}])=>Object.freeze({id,title:catalog,year}));
  const annotated=index.annotate({items}).items;
  assert.equal(annotated.length,items.length);
  for(const [i,m] of annotated.entries()){
    assert.equal(m.publisherTitle,published[m.id].publisher);
    assert.equal(m.title,items[i].title);
    assert.ok(m.officialCount>0);
  }
  const [other, alias, missing]=index.annotate({items:[
    {id:'122926',year:2003},{id:'alias',year:2017},{id:'9999999',year:2017}
  ]}).items;
  assert.equal(alias.publisherTitle,'Spider-Man: Homecoming');
  assert.ok(!other.publisherTitle && !missing.publisherTitle);
});
