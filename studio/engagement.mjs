import {randomBytes} from 'node:crypto';
import {allows,filmKey} from './visibility.mjs';

const WEEK=7*86400000, HOUR=3600000;
const reject=(status=400)=>{throw Object.assign(new Error('Не удалось учесть показ сцены.'),{status})};
const fields=`jobId,clipId,at,activeMs,coveredMs*1.0/durationMs AS watchFraction,
  coveredMs*2>=durationMs AS qualified,coveredMs*10>=durationMs*9 AS completed,
  departed AND activeMs>0 AND activeMs<2000 AND coveredMs*4<durationMs AS skipped,
  interacted`;

// A page issues capabilities, not impressions. Each displayed card has one
// short-lived, session-bound ID. Cumulative reports can arrive out of order.
export function createEngagement(db,{viewerJob,load,clock=Date.now}){
  db.exec(`CREATE TABLE IF NOT EXISTS feed_views(
    owner TEXT NOT NULL, display TEXT NOT NULL, jobId TEXT NOT NULL, clipId TEXT NOT NULL,
    at INTEGER NOT NULL, durationMs INTEGER NOT NULL, activeMs INTEGER NOT NULL,
    coveredMs INTEGER NOT NULL, departed INTEGER NOT NULL, interacted INTEGER NOT NULL,
    exploration INTEGER CHECK(exploration IN (0,1)),
    PRIMARY KEY(owner,display));
    CREATE INDEX IF NOT EXISTS own_views ON feed_views(owner,at DESC);
    CREATE INDEX IF NOT EXISTS views_by_job ON feed_views(jobId);
    CREATE TABLE IF NOT EXISTS feed_shown(
      owner TEXT NOT NULL, jobId TEXT NOT NULL, clipId TEXT NOT NULL, filmKey TEXT NOT NULL,
      at INTEGER NOT NULL, PRIMARY KEY(owner,jobId,clipId));
    CREATE INDEX IF NOT EXISTS shown_by_owner ON feed_shown(owner,at);
    CREATE INDEX IF NOT EXISTS shown_by_job ON feed_shown(jobId);`);
  // Unknown provenance stays NULL, so old views remain in totals only.
  if(!db.prepare('PRAGMA table_info(feed_views)').all().some(c=>c.name==='exploration')){
    db.exec('ALTER TABLE feed_views ADD COLUMN exploration INTEGER CHECK(exploration IN (0,1))');
  }
  const record=db.prepare(`INSERT INTO feed_views
    (owner,display,jobId,clipId,at,durationMs,activeMs,coveredMs,departed,interacted,exploration)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(owner,display) DO UPDATE SET
      activeMs=max(activeMs,excluded.activeMs),coveredMs=max(coveredMs,excluded.coveredMs),
      departed=max(departed,excluded.departed),interacted=max(interacted,excluded.interacted)
    WHERE activeMs<excluded.activeMs OR coveredMs<excluded.coveredMs
      OR departed<excluded.departed OR interacted<excluded.interacted`);
  const recent=db.prepare(`SELECT ${fields} FROM feed_views
    WHERE owner=? AND at>? ORDER BY at DESC,rowid DESC LIMIT 80`);
  const totals=db.prepare(`SELECT count(*) impressions,total(activeMs>0) starts,
      total(qualified) qualified,total(completed) completed,total(skipped) skipped,
      total(interacted) interacted,total(activeMs) activeMs,
      avg(CASE WHEN activeMs>0 THEN watchFraction END) meanCoverage
    FROM (SELECT ${fields} FROM feed_views WHERE owner=? AND at>?)`);
  const breakdown=db.prepare(`SELECT exploration,count(*) impressions,total(activeMs>0) starts,
      total(completed) completed,avg(CASE WHEN activeMs>0 THEN completed END) completionRate
    FROM (SELECT ${fields},exploration FROM feed_views WHERE owner=? AND at>? AND exploration IS NOT NULL)
    GROUP BY exploration`);
  function summary(owner){
    const since=clock()-WEEK;
    const empty={impressions:0,starts:0,completed:0,completionRate:null};
    const segments={exploration:{...empty},other:{...empty}};
    for(const {exploration,...row} of breakdown.all(owner,since))segments[exploration?'exploration':'other']=row;
    return {...totals.get(owner,since),segments};
  }
  // A device can flush its pending receipts after a process restart. Keep
  // opaque tokens for at most an hour. A grant still has to be live at use
  // time. In particular the ledger is never a source of media permissions.
  db.exec(`CREATE TABLE IF NOT EXISTS feed_deliveries(
    serial INTEGER PRIMARY KEY,display TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,
    at INTEGER NOT NULL,jobId TEXT NOT NULL,clipId TEXT NOT NULL,personal INTEGER NOT NULL,
    exploration INTEGER,shown INTEGER NOT NULL DEFAULT 0,interacted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS deliveries_by_owner ON feed_deliveries(owner,serial);
    CREATE INDEX IF NOT EXISTS deliveries_by_job ON feed_deliveries(jobId);`);
  const grant=db.prepare(`INSERT INTO feed_deliveries(display,owner,at,jobId,clipId,personal,exploration)
    VALUES(?,?,?,?,?,?,?)`);
  const getGrant=db.prepare(`SELECT at,jobId,clipId,personal,exploration,shown,interacted
    FROM feed_deliveries WHERE display=? AND owner=? AND at>?`);
  const markShown=db.prepare('UPDATE feed_deliveries SET shown=1 WHERE display=? AND owner=?');
  const markAction=db.prepare('UPDATE feed_deliveries SET interacted=1 WHERE display=? AND owner=?');
  const dropOld=db.prepare('DELETE FROM feed_deliveries WHERE serial<=?');
  const trimOwner=db.prepare(`DELETE FROM feed_deliveries WHERE owner=? AND serial<=(
    SELECT serial FROM feed_deliveries WHERE owner=? ORDER BY serial DESC LIMIT 1 OFFSET 4096)`);
  function atomic(fn){
    db.exec('SAVEPOINT delivery');
    try{fn();db.exec('RELEASE delivery')}
    catch(error){db.exec('ROLLBACK TO delivery; RELEASE delivery');throw error}
  }
  function issue(owner,clips,personal=true){
    if(!clips.length)return;
    const at=clock();
    atomic(()=>{
      let serial;
      for(const clip of clips){
        const display=randomBytes(18).toString('base64url');
        const exploration=typeof clip.exploration==='boolean'?Number(clip.exploration):null;
        serial=grant.run(display,owner,at,clip.jobId,clip.id,+personal,exploration).lastInsertRowid;
        clip[personal?'display':'delivery']=display;
      }
      // Keep a bounded window even if garbage collection has not run yet.
      if(serial>4096)trimOwner.run(owner,owner);
      if(serial>262144)dropOld.run(serial-262144);
    });
  }
  function lookup(owner,display){
    return typeof display==='string'&&display.length===24?getGrant.get(display,owner,clock()-HOUR):null;
  }
  function authorized(owner,entry){
    const {jobId,clipId}=entry;
    const job=viewerJob(owner,jobId);
    if(!allows(job,clipId)||entry.personal&&job.publication&&
      (job.publication.state!=='live'||!job.publication.clipIds.includes(clipId)))reject(404);
    const clip=load(jobId).clips.find(c=>c.id===clipId);
    if(!clip)reject(404);
    return {clip,key:filmKey(job)};
  }
  // Brief appearances suppress repeats, independently of the one-second
  // analytics threshold. Asset downloads, grants and cursor reads do not.
  const insertShown=db.prepare(`INSERT INTO feed_shown VALUES(?,?,?,?,?)
    ON CONFLICT(owner,jobId,clipId) DO UPDATE SET at=excluded.at,filmKey=excluded.filmKey`);
  const selectShown=db.prepare(`SELECT jobId||':'||clipId AS id FROM feed_shown
    WHERE owner=? AND at>? ORDER BY at DESC`);
  function show(owner,display){
    const entry=lookup(owner,display);
    if(!entry)reject(410);
    if(entry.shown)return;
    const {key}=authorized(owner,entry);
    atomic(()=>{
      markShown.run(display,owner);
      insertShown.run(owner,entry.jobId,entry.clipId,key,clock());
    });
  }
  function report(owner,body){
    const {display,visibleMs,activeMs,coveredMs,departed}=body;
    const entry=lookup(owner,display);
    if(!entry?.personal)reject(410);
    const {jobId,clipId}=entry,now=clock(),elapsed=now-entry.at;
    const {clip}=authorized(owner,entry);
    const durationMs=Math.round(1000*(clip.end-clip.start));
    if(![visibleMs,activeMs,coveredMs,durationMs].every(Number.isSafeInteger)||durationMs<1||
      visibleMs<1000||visibleMs>elapsed+100||activeMs<0||activeMs>visibleMs||
      coveredMs<0||coveredMs>durationMs||coveredMs>activeMs*16||
      typeof departed!=='boolean'||(departed&&activeMs===0))reject();
    if(!entry.shown)show(owner,display);
    record.run(owner,display,jobId,clipId,now,durationMs,activeMs,coveredMs,+departed,entry.interacted,entry.exploration);
  }
  // Reactions are counted only after the corresponding action is saved.
  // A fast click can precede the first report. It cannot create an impression.
  function action(owner,{display,jobId,clipId,type}){
    if(!['select','deselect','dislike'].includes(type))return;
    const entry=lookup(owner,display);
    if(!entry||entry.jobId!==jobId||entry.clipId!==clipId)return;
    markAction.run(display,owner);
    db.prepare('UPDATE feed_views SET interacted=1 WHERE owner=? AND display=?').run(owner,display);
  }
  return {
    issue,show,report,action,summary,
    shown:owner=>selectShown.all(owner,clock()-24*HOUR).map(row=>row.id),
    history:owner=>recent.all(owner,clock()-WEEK).map(row=>({...row,qualified:!!row.qualified,
      skipped:!!row.skipped,completed:!!row.completed,interacted:!!row.interacted})),
    reset(owner){
      db.prepare('DELETE FROM feed_views WHERE owner=?').run(owner);
      db.prepare('DELETE FROM feed_shown WHERE owner=?').run(owner);
      db.prepare('DELETE FROM feed_deliveries WHERE owner=?').run(owner);
    },
    restore(owner,key,displays=[]){
      if(!Array.isArray(displays)||displays.length>256)reject();
      const replacements=[];
      // Undo returns to the same position. The old receipt remains consumed:
      // retrying it must not re-hide a just-restored scene. Issue fresh tokens
      // only for still-authorized cards originally delivered to this profile.
      for(const previous of new Set(displays)){
        const entry=lookup(owner,previous);
        if(!entry)continue;
        try{
          if(authorized(owner,entry).key!==key)continue;
        }catch(e){if(e.status===404)continue;throw e}
        const clip={jobId:entry.jobId,id:entry.clipId};
        if(entry.exploration!=null)clip.exploration=!!entry.exploration;
        issue(owner,[clip],!!entry.personal);
        replacements.push({previous,current:clip.display||clip.delivery});
      }
      db.prepare('DELETE FROM feed_shown WHERE owner=? AND filmKey=?').run(owner,key);
      return replacements;
    },
    drop(jobId){
      db.prepare('DELETE FROM feed_views WHERE jobId=?').run(jobId);
      db.prepare('DELETE FROM feed_shown WHERE jobId=?').run(jobId);
      db.prepare('DELETE FROM feed_deliveries WHERE jobId=?').run(jobId);
    },
    expire(){
      const now=clock();
      db.prepare('DELETE FROM feed_views WHERE at<=?').run(now-WEEK);
      db.prepare('DELETE FROM feed_shown WHERE at<=?').run(now-24*HOUR);
      db.prepare('DELETE FROM feed_deliveries WHERE at<=?').run(now-HOUR);
    }
  };
}
