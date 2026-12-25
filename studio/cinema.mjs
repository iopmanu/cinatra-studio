// External film cards have their own exposure history. A visible poster is not
// a local playback, a completed view, an opinion or a publication grant.
import {randomBytes} from 'node:crypto';
import {createFeedPages} from './pages.mjs';
import {movieYears} from './catalog.mjs';
import {createCinemaActivity} from './cinema-activity.mjs';

const day=86_400_000, receiptTTL=3_600_000;
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};

export function createCinema(db,{releases,inventory=()=>releases,canSearch=()=>false,titles,visibility,discovery,client,manual=()=>[],clock=Date.now,keyFor=id=>id}){
  const paginate=createFeedPages({clock});
  db.exec(`CREATE TABLE IF NOT EXISTS cinema_receipts(
    token TEXT PRIMARY KEY,owner TEXT,movie TEXT,issued INTEGER,shown INTEGER,visibleAt INTEGER);
    CREATE INDEX IF NOT EXISTS cinema_owner ON cinema_receipts(owner,issued);
    CREATE INDEX IF NOT EXISTS cinema_shown ON cinema_receipts(owner,shown);`);
  const q=sql=>db.prepare(sql);
  // The first visible frame suppresses a repeat. The one-second impression
  // or deliberate interaction remains a separate fact for activity metrics.
  // Old rows have only shown. A late receipt never extends their lifetime.
  if(!q('PRAGMA table_info(cinema_receipts)').all().some(row=>row.name==='visibleAt'))
    db.exec('ALTER TABLE cinema_receipts ADD COLUMN visibleAt INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS cinema_visible ON cinema_receipts(owner,coalesce(visibleAt,shown))');
  const seen=q('SELECT DISTINCT movie FROM cinema_receipts WHERE owner=? AND coalesce(visibleAt,shown)>?');
  const insert=q('INSERT INTO cinema_receipts(token,owner,movie,issued) VALUES(?,?,?,?)');
  const confirm=q('UPDATE cinema_receipts SET shown=coalesce(shown,?) WHERE token=? AND owner=? AND issued>?');
  const arrived=q(`UPDATE cinema_receipts SET visibleAt=coalesce(visibleAt,shown,?)
    WHERE token=? AND owner=? AND issued>?`);
  const trim=q(`DELETE FROM cinema_receipts WHERE rowid IN (
    SELECT rowid FROM cinema_receipts WHERE owner=? AND shown IS NULL AND visibleAt IS NULL ORDER BY issued DESC,rowid DESC LIMIT -1 OFFSET 512)`);
  const ids=owner=>new Set(seen.all(owner,clock()-day).map(r=>r.movie));
  const activity=createCinemaActivity(db,{clock,day,receiptTTL,show});
  function issueCard(owner,id,surface='cinema',scenes=releases.get(id)){
    const display=randomBytes(24).toString('base64url');
    insert.run(display,owner,id,clock());
    activity.attach(display,surface,scenes);
    return display;
  }
  function acknowledge(owner,token,statement){
    if(typeof token!=='string'||! /^[A-Za-z0-9_-]{32}$/.test(token))fail(400,'Неверная карточка фильма.');
    const now=clock();
    if(!statement.run(now,token,owner,now-receiptTTL).changes)fail(410,'Карточка фильма устарела.');
  }
  function show(owner,token){
    acknowledge(owner,token,confirm);
  }
  function visible(owner,token){
    acknowledge(owner,token,arrived);
  }
  async function page(owner,params,issue=true){
    const surface=params.get('surface')??'cinema';
    if(params.getAll('surface').length>1||!['feed','cinema'].includes(surface))
      fail(400,'Неизвестный раздел.');
    if(!params.has('limit'))fail(400,'Укажите размер страницы.');
    const period=movieYears(params);
    const byYear=period.since!=null||period.until!=null;
    if(byYear&&surface!=='cinema')fail(400,'Выберите период в ленте.');
    const unrated=params.has('unrated');
    if(unrated&&(params.get('unrated')!=='1'||params.getAll('unrated').length!==1||surface!=='cinema'))
      fail(400,'Неизвестный фильтр оценок.');
    const result=await paginate(owner,null,params,async({limit,excludedIds})=>{
      const installed=await inventory();
      const prior=new Set(excludedIds);
      const recent=ids(owner);
      const allowed=installed.eligible(visibility.hidden(owner));
      // An inline suggestion should add a film that cannot already appear
      // in local playback. Apply this constraint before ranking and paging.
      const local=surface==='feed'?new Set(visibility.library(owner,true).map(job=>job.sourceId)):null;
      // The active page keeps its already delivered cards, even if a viewer
      // just liked one of them. A fresh traversal reapplies the full filter.
      const rated=()=>new Set(manual(owner).map(v=>v.id));
      const marked=unrated?rated():null;
      const eligible=local?allowed.filter(id=>!local.has(id))
        :marked?allowed.filter(id=>prior.has('movie:'+id)||!marked.has(id)):allowed;
      const choices=eligible.filter(id=>!prior.has('movie:'+id)&&!recent.has(id));
      const previous=eligible.filter(id=>prior.has('movie:'+id)).length;
      const {items,signals,total,catalogSize,retrieval}=await discovery.directory(owner,choices,limit,period);
      const ordered=await releases.order(items.map(m=>m.id),signals.filter(s=>s.origin==='manual'));
      const current=ids(owner);
      const latest=unrated?rated():null;
      if(latest&&(latest.size!==marked.size||[...latest].some(id=>!marked.has(id))))
        fail(409,'Оценки изменились. Обновите подборку.');
      const blocked=new Set(visibility.hidden(owner).map(f=>f.filmKey));
      const known=new Map(signals.filter(s=>s.origin==='manual').map(s=>[s.id,s.weight]));
      const clips=items.map(({id,title,ruTitle,genres,year,reason,channels,ratingDataset,priorMatch})=>{
        if(current.has(id)||blocked.has('movie:'+id))fail(409,'Список фильмов изменился.');
        const scenes=ordered.get(id);
        if(!scenes.length||!choices.includes(id))fail(503,'Не удалось получить официальный источник.');
        return {id,jobId:'movie',title:titles[id]||ruTitle||title,original:title,year,genres,reason,
          ...(ratingDataset?{ratingDataset}:{}),
          ...(priorMatch==='interests'?{matchedGenres:true}:{}),
          personalized:channels?.includes('history')===true,vote:known.get(id)||0,scenes};
      });
      // Exclude earlier impressions outside this cursor chain only. Cards already
      // in this traversal count towards its total, even after their acknowledgement.
      const scope={catalog:catalogSize??retrieval?.catalogSize??null,films:installed.filmCount,scenes:installed.sceneCount,
        ...(installed.directory?{directory:{...installed.directory,search:canSearch()},recent:installed.recent}:{}),
        hidden:installed.filmCount-allowed.length,seen:eligible.length-previous-choices.length,
        ...(unrated?{rated:allowed.length-eligible.length}:{}),
        ...(byYear?{period:{...period,excluded:Math.max(0,choices.length-total)}}:{}),
        ...(local?{local:allowed.length-eligible.length}:{})};
      return {clips,scope,profileSize:signals.length,librarySize:eligible.length,hiddenFilms:visibility.hidden(owner),
        page:{total:total+previous,hasMore:total>clips.length}};
    },'cinema:'+surface+(unrated?':unrated':'')+(byYear?':'+(period.since??'')+':'+(period.until??''):''));
    const items=result.clips.map(({jobId,...item})=>item);
    if(issue&&items.length){
      db.exec('BEGIN IMMEDIATE');
      try {
        for(const card of items)card.display=issueCard(owner,card.id,surface,card.scenes);
        trim.run(owner);
        db.exec('COMMIT');
      } catch(error) { db.exec('ROLLBACK');throw error; }
    }
    return {items,page:result.page,scope:result.scope,profileSize:result.profileSize,librarySize:result.librarySize,
      hiddenFilms:result.hiddenFilms};
  }
  function expire(){
    const now=clock();
    q(`DELETE FROM cinema_receipts WHERE (shown IS NULL AND visibleAt IS NULL AND issued<=?)
      OR coalesce(shown,visibleAt)<=?`).run(now-receiptTTL,now-day);
  }
  function restore(owner,key,reissue=false,previousDisplay,surface='cinema'){
    if(!['feed','cinema'].includes(surface))fail(400,'Неизвестный раздел.');
    if(!key.startsWith('movie:'))return;
    const id=key.slice(6);
    const scenes=reissue?activity.previous(owner,id,previousDisplay,releases.get(id),surface):[];
    // Invalidate outstanding confirmations, even from another tab. An immediate
    // undo can put the card back on screen, so it needs its own fresh receipt.
    q('DELETE FROM cinema_receipts WHERE owner=? AND movie=?').run(owner,id);
    if(scenes.length){
      const display=issueCard(owner,id,surface,scenes);
      trim.run(owner);
      return display;
    }
  }
  // A detail view is a temporary reference, never an implicit like. The shelf
  // has its own exposure and veto rules, even for access via a direct URL.
  async function alternatives(owner,id){
    const source=await client.source(id);
    if(!source)fail(404,'Фильм не найден в каталоге.');
    const installed=await inventory();
    const choices=()=>{
      if(visibility.excludedIds(owner).includes(keyFor(id)))return [];
      const recent=ids(owner);
      return installed.eligible(visibility.hidden(owner)).filter(key=>key!==keyFor(id)&&!recent.has(key));
    };
    const eligibleIds=choices();
    if(!eligibleIds.length)return {items:[]};
    const {items}=await client.movies({signals:[{id,weight:1}],eligibleIds,blockedIds:[id],limit:10});
    const current=new Set(choices());
    // Preserve the ranker's order. With a missing shard or sparse metadata,
    // don't fill an unrelated genre with three globally popular titles.
    const labels=new Set(source.genres.filter(g=>g!=='IMAX'&&g!=='(no genres listed)'));
    const selected=items.filter(m=>current.has(m.id)&&releases.get(m.id).length
      &&(m.reasonMovieId===id||m.genres.some(g=>labels.has(g)))).slice(0,3);
    // Discard contextual evidence so navigating to the card cannot attribute
    // a preference to a viewer who only opened a title.
    const cards=movies=>installed.annotate({items:movies.map(({id,title,ruTitle,genres,year,rating,ratingsCount,ratingDataset,ratingMovieId})=>
      ({id,title,ruTitle,genres,year,rating,ratingsCount,ratingDataset,ratingMovieId}))}).items;
    if(selected.length||!current.size)return {items:cards(selected)};
    // Offer alternatives for browsing without attributing similarity. Always
    // check the previous and current permissions after an asynchronous call.
    const dated=Number.isInteger(source.year)&&source.year>=1000&&source.year<=9999;
    const since=dated?source.year-source.year%10:null, until=dated?since+9:null;
    async function browse(range){
      const candidateIds=choices().filter(key=>current.has(key));
      if(!candidateIds.length)return {items:[],total:0};
      const page=await discovery.directory(owner,candidateIds,6,range,id);
      const allowed=new Set(choices());
      return {total:page.total,items:page.items.filter(m=>allowed.has(m.id)&&current.has(m.id)
        &&Number.isInteger(m.year)&&m.year>=range.since&&m.year<=(range.until??9999)
        &&releases.get(m.id).length).slice(0,3)};
    }
    if(dated){
      const period=await browse({since,until});
      if(period.items.length)return {items:[],period:{since,until,items:cards(period.items)}};
      if(period.total)return {items:[]};
    }
    // The source year is absent or no release is available in its decade.
    // Ask for the whole dated inventory and label the wider scope explicitly.
    const other=await browse({since:1000});
    return other.items.length?{items:[],other:cards(other.items)}:{items:[]};
  }
  function reset(owner){q('DELETE FROM cinema_receipts WHERE owner=?').run(owner)}
  return {show,visible,page,alternatives,expire,restore,reset,record:activity.record,summary:activity.summary};
}
