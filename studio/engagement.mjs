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
  const issued=new Map();
  function issue(owner,clips,personal=true){
    const at=clock();
    for(const clip of clips){
      const display=randomBytes(18).toString('base64url');
      if(issued.size>=32768)issued.delete(issued.keys().next().value);
      const exploration=typeof clip.exploration==='boolean'?Number(clip.exploration):null;
      issued.set(display,{owner,at,personal,jobId:clip.jobId,clipId:clip.id,interacted:0,exploration});
      clip[personal?'display':'delivery']=display;
    }
  }
  function lookup(owner,display){
    const entry=issued.get(display);
    return entry?.owner===owner&&entry.at>clock()-HOUR?entry:null;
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
    insertShown.run(owner,entry.jobId,entry.clipId,key,clock());
    entry.shown=true;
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
    entry.interacted=1;
    db.prepare('UPDATE feed_views SET interacted=1 WHERE owner=? AND display=?').run(owner,display);
  }
  function remove(condition){
    for(const [id,entry] of issued)if(condition(entry))issued.delete(id);
  }
  return {
    issue,show,report,action,summary,
    shown:owner=>selectShown.all(owner,clock()-24*HOUR).map(row=>row.id),
    history:owner=>recent.all(owner,clock()-WEEK).map(row=>({...row,qualified:!!row.qualified,
      skipped:!!row.skipped,completed:!!row.completed,interacted:!!row.interacted})),
    reset(owner){
      db.prepare('DELETE FROM feed_views WHERE owner=?').run(owner);
      db.prepare('DELETE FROM feed_shown WHERE owner=?').run(owner);
      remove(entry=>entry.owner===owner);
    },
    restore(owner,key){
      db.prepare('DELETE FROM feed_shown WHERE owner=? AND filmKey=?').run(owner,key);
    },
    drop(jobId){
      db.prepare('DELETE FROM feed_views WHERE jobId=?').run(jobId);
      db.prepare('DELETE FROM feed_shown WHERE jobId=?').run(jobId);
      remove(entry=>entry.jobId===jobId);
    },
    expire(){
      const now=clock();
      db.prepare('DELETE FROM feed_views WHERE at<=?').run(now-WEEK);
      db.prepare('DELETE FROM feed_shown WHERE at<=?').run(now-24*HOUR);
      remove(entry=>entry.at<=now-HOUR);
    }
  };
}
