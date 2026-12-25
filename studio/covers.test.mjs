import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {coverStyle} from './movies/covers.js';

const art=readFileSync(new URL('./movies/posters.svg', import.meta.url),'utf8');
const motifs=[...art.matchAll(/<symbol id="art-(\w+)"/g)].map(m=>m[1]);

test('genre illustrations resolve across catalogues, including missing and unsupported genres',()=>{
  const genres=['Animation','Children','Horror','Film-Noir','Crime','Documentary','Musical','Western',
    'War','Mystery','Sci-Fi','Fantasy','Romance','Adventure','Action','Comedy','Thriller','Drama','IMAX',null];
  assert.equal(new Set(motifs).size,motifs.length);
  const used=new Set();
  for(const name of genres){
    for(let i=1001;i<=1200;i++){
      const movie={id:String(i),title:'Example',genres:name?[name]:[]};
      const [motif,tint]=coverStyle(movie);
      assert.ok(motifs.includes(motif));
      assert.ok(Number.isInteger(tint)&&tint>=0&&tint<20);
      assert.notEqual(motif,'cosmos');
      if(!name||name==='IMAX')assert.ok(['sunset','focus','arch','marquee','scape','platform'].includes(motif));
      used.add(motif);
    }
  }
  assert.ok(used.size>=18);
});

test('use consistent artwork for the same title across feed and search, regardless of genre order',()=>{
  const id='109487';
  const item={id,title:'Interstellar',ruTitle:'Интерстеллар',genres:['Adventure','Sci-Fi']};
  assert.deepEqual(coverStyle(item),coverStyle({id,title:item.ruTitle,original:item.title,genres:['Sci-Fi','Adventure']}));
  assert.equal(coverStyle(item)[0],'cosmos');
  assert.notEqual(coverStyle({id:'1213',title:'Goodfellas',genres:['Crime','Drama']})[0],'cosmos');
  assert.notEqual(coverStyle({id:'1213',title:'Moon',genres:['Drama']})[0],'cosmos');
  assert.equal(coverStyle({id:'1213',title:'Basketball',genres:['Drama']})[0],'court');
});
