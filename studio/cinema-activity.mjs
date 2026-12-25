import {validKey} from './web/release.js';
// Per-impression choices. This table extends the existing, expiring receipt.
// The film order is public. No external history, media or playback is collected.
export function createCinemaActivity(db,{clock,day,receiptTTL,show}){
  db.exec(`CREATE TABLE IF NOT EXISTS cinema_activity(
    token TEXT PRIMARY KEY, surface TEXT NOT NULL, videos TEXT NOT NULL,
    multiple INTEGER NOT NULL, reordered INTEGER NOT NULL,
    selected INTEGER NOT NULL DEFAULT 0, details INTEGER NOT NULL DEFAULT 0,
    firstRank INTEGER, plain INTEGER);
    CREATE TRIGGER IF NOT EXISTS cinema_cleanup AFTER DELETE ON cinema_receipts
      BEGIN DELETE FROM cinema_activity WHERE token=OLD.token; END;`);
  const prepare=sql=>db.prepare(sql);
  const issue=prepare(`INSERT INTO cinema_activity(token,surface,videos,multiple,reordered) VALUES(?,?,?,?,?)`);
  const find=prepare(`SELECT a.* FROM cinema_receipts r JOIN cinema_activity a ON a.token=r.token
    WHERE r.token=? AND r.owner=? AND r.issued>?`);
  const select=prepare('UPDATE cinema_activity SET selected=1 WHERE token=?');
  const details=prepare('UPDATE cinema_activity SET details=1 WHERE token=?');
  const open=prepare('UPDATE cinema_activity SET firstRank=?,plain=? WHERE token=? AND firstRank IS NULL');
  const aggregate=prepare(`SELECT a.surface, count(*) AS cards, sum(multiple) AS multiple,
      sum(selected) AS selected, sum(details) AS details, count(firstRank) AS opened,
      sum(reordered) AS reordered,
      sum(CASE WHEN reordered=1 AND plain=0 THEN 1 ELSE 0 END) AS personalOpens,
      sum(CASE WHEN reordered=1 AND plain=0 AND firstRank=1 THEN 1 ELSE 0 END) AS personalFirst,
      sum(CASE WHEN reordered=1 AND plain=1 THEN 1 ELSE 0 END) AS originalOpens
    FROM cinema_receipts r JOIN cinema_activity a ON a.token=r.token
    WHERE r.owner=? AND r.shown>? GROUP BY a.surface`);
  function attach(display,surface,scenes){
    const ids=scenes.map(s=>s.videoId);
    const reordered=scenes.length>1&&scenes.every(s=>Number.isInteger(s.plainRank))
      &&scenes.some((s,i)=>s.plainRank!==i+1);
    issue.run(display,surface,JSON.stringify(ids),Number(ids.length>1),Number(reordered));
  }
  // Only restore the order if it belonged to this exact profile, movie and
  // surface, and the public scene set is still identical after a restart.
  function previous(owner,id,display,scenes,surface){
    if(typeof display!=='string'||!/^[-\w]{32}$/.test(display))return scenes;
    const row=prepare(`SELECT a.videos FROM cinema_activity a JOIN cinema_receipts r USING(token)
      WHERE r.owner=? AND r.movie=? AND r.token=? AND a.surface=?`).get(owner,id,display,surface);
    if(!row)return scenes;
    const byId=new Map(scenes.map((s,i)=>[s.videoId,{...s,plainRank:i+1}]));
    const ordered=JSON.parse(row.videos).map(v=>byId.get(v));
    return ordered.length===scenes.length&&ordered.every(Boolean)?ordered:scenes;
  }
  function record(owner,event){
    const {display,type,videoId,original=false}=event??{};
    const invalid=()=>{throw Object.assign(new Error('Недопустимое действие с карточкой.'),{status:400})};
    if(typeof display!=='string'||!/^[\w-]{32}$/.test(display)||!['select','open','details'].includes(type)
      ||typeof original!=='boolean')invalid();
    const row=find.get(display,owner,clock()-receiptTTL);
    if(!row)throw Object.assign(new Error('Карточка фильма устарела.'),{status:410});
    if(original&&!row.reordered)invalid();
    let rank;
    if(type==='details'){
      if(videoId!==undefined||original)invalid();
    }else{
      if(row.surface!=='cinema'||!validKey(videoId))invalid();
      rank=JSON.parse(row.videos).indexOf(videoId)+1;
      if(!rank||type==='select'&&!row.multiple)invalid();
    }
    db.exec('BEGIN IMMEDIATE');
    try{
      // A deliberate selection confirms an impression even on a quick click.
      // Replays neither extend the TTL nor inflate the per-card counts.
      show(owner,display);
      if(type==='details')details.run(display);
      else if(type==='select')select.run(display);
      else open.run(rank,Number(original),display);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error}
  }
  function summary(owner){
    const empty=()=>({cards:0,multiple:0,selected:0,details:0,opened:0,reordered:0,
      personalOpens:0,personalFirst:0,originalOpens:0});
    const result={cinema:empty(),feed:empty()};
    for(const {surface,...metrics} of aggregate.all(owner,clock()-day))result[surface]=metrics;
    return result;
  }
  return {attach,record,summary,previous};
}
