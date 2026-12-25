import {createMovieKeys} from './movie-keys.mjs';
const DAY=86400000;
export const filmKey=job=>job.sourceId?'movie:'+job.sourceId:'file:'+(job.groupId||job.id);
export const allows=(job,clipId)=>job?.status==='ready'&&(!job.allowed||job.allowed.includes(clipId));
export const visibleScenes=(job,analysis)=>analysis.clips.filter(c=>allows(job,c.id));
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};

// The owner's project and the viewer-facing selection have different capabilities.
// A share never grants access to the project, source metadata or the unselected media.
export function createVisibility(db,examples,{delayMs=60000,clock=Date.now,publicTitles={},ratings,identity=createMovieKeys()}={}){
  if(!Number.isSafeInteger(delayMs)||delayMs<1000||delayMs>=DAY)throw new Error('Invalid publication delay');
  const q=sql=>db.prepare(sql);
  const upgrade=!q("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hidden_films'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS publications(
    jobId TEXT PRIMARY KEY,title TEXT NOT NULL,clipIds TEXT NOT NULL,approvedAt INTEGER NOT NULL,availableAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hidden_films(
    owner TEXT,filmKey TEXT,jobId TEXT,clipId TEXT,at INTEGER,PRIMARY KEY(owner,filmKey));
    CREATE TABLE IF NOT EXISTS feed_receipts(
    owner TEXT,requestId TEXT,at INTEGER,PRIMARY KEY(owner,requestId));`);
  const project=`SELECT j.id,j.owner,j.at,j.meta,p.title,p.clipIds,p.availableAt
    FROM jobs j LEFT JOIN publications p ON p.jobId=j.id WHERE j.at>?`;
  const own=(owner,id)=>q(project+' AND j.owner=? AND j.id=?').get(clock()-DAY,owner,id);
  function publication(row){
    const serverNow=clock(),live=row.availableAt!=null;
    return {state:!live?'private':row.availableAt>serverNow?'pending':'live',
      serverNow,delayMs,expiresAt:row.at+DAY,availableAt:row.availableAt,
      title:row.title??'',clipIds:live?JSON.parse(row.clipIds):[]};
  }
  const ownerView=row=>{
    const meta=JSON.parse(row.meta);
    if(meta.sourceId)meta.sourceId=identity.id(meta.sourceId);
    return {...meta,publication:publication(row)};
  };
  function sharedView(row,owner){
    if(!row||row.availableAt==null||row.availableAt>clock()||row.at+DAY<=clock())return null;
    const {status,sourceId}=JSON.parse(row.meta);
    if(status!=='ready')return null;
    const allowed=JSON.parse(row.clipIds);
    return {id:row.id,title:row.title,sourceId:identity.id(sourceId)||null,status,shared:row.owner!==owner,
      allowed,count:allowed.length,version:row.availableAt};
  }
  function getJob(owner,id){
    const demo=examples().get(id);
    if(demo)return demo;
    const row=own(owner,id);
    return row?ownerView(row):null;
  }
  function listJobs(owner){
    return [...q(project+' AND j.owner=? ORDER BY j.at DESC').all(clock()-DAY,owner).map(ownerView),
      ...examples().values()];
  }
  function viewerJob(owner,id){
    return getJob(owner,id)??sharedView(q(project+' AND j.id=?').get(clock()-DAY,id),owner);
  }
  function library(owner,feed=false){
    const now=clock();
    const rows=q(project+' AND (j.owner=? OR p.availableAt<=?) ORDER BY j.at DESC')
      .all(now-DAY,owner,now);
    const result=[...examples().values()].filter(j=>!j.studioOnly);
    for(const row of rows){
      const job=!feed&&row.owner===owner?ownerView(row):sharedView(row,owner);
      if(job?.status==='ready')result.push(job);
    }
    return result;
  }
  // Revalidate the grant after awaiting external ranking, including re-publication.
  function current(job,owner){
    if(job.demo)return true;
    if(!job.allowed)return !!own(owner,job.id);
    const live=sharedView(q(project+' AND j.id=?').get(clock()-DAY,job.id),owner);
    return live?.version===job.version;
  }
  function changePublication(owner,id,body,load){
    const row=own(owner,id);
    if(!row)fail(404,'Нет такой загрузки.');
    if(body===null){
      q('DELETE FROM publications WHERE jobId=?').run(id);
    }else{
      if(row.availableAt!=null)fail(409,'Сначала снимите текущую публикацию.');
      if(JSON.parse(row.meta).status!=='ready')fail(409,'Дождитесь окончания обработки.');
      if(body.consent!==true)fail(400,'Подтвердите разрешение на публикацию.');
      const title=typeof body.title==='string'?body.title.replace(/[\x00-\x1f]/g,' ').trim():'';
      if(!title||title.length>100)fail(400,'Укажите публичное название до 100 символов.');
      const ids=body.clipIds;
      const known=new Set(load(id).clips.map(c=>c.id));
      if(!Array.isArray(ids)||!ids.length||ids.length>12||!ids.every(k=>known.delete(k)))
        fail(400,'Выберите от 1 до 12 разных сцен этого видео.');
      const now=clock();
      if(now+delayMs>=row.at+DAY)fail(409,'Срок хранения закончится до публикации.');
      q('INSERT INTO publications VALUES(?,?,?,?,?)').run(id,title,JSON.stringify(ids),now,now+delayMs);
    }
    const updated=own(owner,id);
    if(!updated)fail(404,'Срок хранения закончился.');
    return {publication:publication(updated)};
  }
  function hidden(owner){
    // Never store or disclose a private filename in another viewer's history.
    const titles=new Map(library(owner).map(j=>[filmKey(j),j.title]));
    const negatives=new Set(ratings?.rejected(owner)??[]);
    const keys=new Set(q('SELECT filmKey FROM hidden_films WHERE owner=? AND at>? ORDER BY at DESC,rowid DESC')
      .all(owner,clock()-7*DAY).map(r=>identity.film(r.filmKey)));
    // A rating is an independent veto, with its own expiry and undo. Do not
    // copy it into hidden_films or turn a catalogue-only vote into a dead card.
    for(const id of negatives)if(titles.has('movie:'+id)||Object.hasOwn(publicTitles,id))keys.add('movie:'+id);
    return [...keys].map(filmKey=>{
      const id=filmKey.startsWith('movie:')?filmKey.slice(6):null;
      return {filmKey,title:titles.get(filmKey)??(id&&publicTitles[id])??'Недоступное видео',
        ...(negatives.has(id)?{rejected:true}:{})};
    });
  }
  function excludedIds(owner){
    const ids=new Set(ratings?.rejected(owner)??[]);
    for(const row of q("SELECT filmKey FROM hidden_films WHERE owner=? AND at>? AND filmKey LIKE 'movie:%'")
      .all(owner,clock()-7*DAY))ids.add(identity.id(row.filmKey.slice(6)));
    return [...ids];
  }
  // The caller owns a transaction. An earlier hide/undo may arrive after a
  // newer rating from another tab. It must not silently erase that rating.
  function reopen(owner,key,clearRating){
    const id=typeof key==='string'&&key.startsWith('movie:')?key.slice(6):null;
    const rejected=!!id&&ratings?.rejected(owner).includes(id);
    if(!!rejected!==(clearRating===true))fail(409,'Оценка изменилась. Обновите список.');
    const restored=restore(owner,key);
    if(rejected)ratings.removeRejection(owner,id);
    return restored||!!rejected;
  }
  function hide(owner,jobId,clipId,key,at){
    q('INSERT OR REPLACE INTO hidden_films VALUES(?,?,?,?,?)').run(owner,key,jobId,clipId,at);
  }
  function restore(owner,key){
    if(typeof key!=='string'||! /^(?:movie:\d{1,10}|file:[a-z0-9-]{1,64})$/.test(key))
      fail(400,'Проверьте идентификатор фильма.');
    let changed=false;
    for(const member of identity.films(key)){
      const row=q('SELECT jobId,clipId FROM hidden_films WHERE owner=? AND filmKey=?').get(owner,member);
      if(!row)continue;
      q("DELETE FROM events WHERE owner=? AND jobId=? AND clipId=? AND type='dislike'").run(owner,row.jobId,row.clipId);
      q('DELETE FROM hidden_films WHERE owner=? AND filmKey=?').run(owner,member);
      changed=true;
    }
    return changed;
  }
  function receive(owner,requestId,at) {
    if(typeof requestId!=='string'||!/^[a-f0-9]{32}$/.test(requestId))fail(400,'Некорректное действие.');
    return q('INSERT OR IGNORE INTO feed_receipts VALUES(?,?,?)').run(owner,requestId,at).changes===1;
  }
  function hideTitle(owner,id,requestId){
    if(typeof id!=='string'||! /^(?:[1-9]\d{0,9})$/.test(id)||!Object.hasOwn(publicTitles,id))
      fail(400,'Неизвестный фильм.');
    const at=clock(),key='movie:'+id;
    db.exec('BEGIN IMMEDIATE');
    try {
      const change=receive(owner,requestId,at);
      // Do not replace a reaction to a local clip. Restore must still clear it.
      if(change)q(`INSERT INTO hidden_films VALUES(?,?,NULL,NULL,?)
        ON CONFLICT(owner,filmKey) DO UPDATE SET at=excluded.at`).run(owner,key,at);
      db.exec('COMMIT');
      return change;
    } catch(error) { db.exec('ROLLBACK');throw error; }
  }
  function record(owner,job,clipId,type,requestId){
    const key=filmKey(job),at=clock();
    db.exec('BEGIN IMMEDIATE');
    try{
      // A page may be reloaded while a keepalive request is still in flight.
      // A late replay must not undo a more recent reset or restore.
      if(type==='dislike'&&requestId!=null){
        if(!receive(owner,requestId,at)){db.exec('COMMIT');return false}
      }
      if(type==='dislike'||type==='undislike')restore(owner,key);
      if(type==='dislike')hide(owner,job.id,clipId,key,at);
      q('INSERT INTO events VALUES(?,?,?,?,?)').run(owner,at,job.id,clipId,type);
      db.exec('COMMIT');
      return true;
    }catch(e){db.exec('ROLLBACK');throw e}
  }
  function reset(owner){ q('DELETE FROM hidden_films WHERE owner=?').run(owner); }
  function drop(jobId){
    q('DELETE FROM publications WHERE jobId=?').run(jobId);
    q('DELETE FROM hidden_films WHERE filmKey=?').run('file:'+jobId);
  }
  function expire(){
    q('DELETE FROM hidden_films WHERE at<=?').run(clock()-7*DAY);
    q('DELETE FROM feed_receipts WHERE at<=?').run(clock()-DAY);
  }
  // Honor existing active negative reactions when upgrading from clip-only feedback.
  if(upgrade){
    const decisions=q(`SELECT * FROM (SELECT *,row_number() OVER (
      PARTITION BY owner,jobId,clipId ORDER BY at DESC,rowid DESC) AS position
      FROM events WHERE at>? AND type IN ('select','deselect','dislike','undislike'))
      WHERE position=1 AND type='dislike' ORDER BY at`).all(clock()-7*DAY);
    for(const {owner,jobId,clipId,at} of decisions){
      const job=getJob(owner,jobId);
      if(job){
        const key=filmKey(job);
        restore(owner,key);
        hide(owner,jobId,clipId,key,at);
      }
    }
  }
  return {getJob,listJobs,viewerJob,library,current,changePublication,hidden,excludedIds,hideTitle,restore,reopen,record,reset,drop,expire};
}
