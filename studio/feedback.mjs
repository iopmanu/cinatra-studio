// Owner-only console report. There is deliberately no endpoint for reading feedback.
import {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
const path=resolve(process.env.STUDIO_DIR || resolve(import.meta.dirname,'.data'),'studio.sqlite');
const db=new DatabaseSync(path,{readOnly:true});
const flags=process.argv.slice(2);
const rows=db.prepare('SELECT at, difficulty, comment, selected FROM feedback WHERE at>? ORDER BY at').all(Date.now()-30*86400000);
const summary={responses:rows.length,counts:{easy:0,medium:0,hard:0}};
for(const r of rows)summary.counts[r.difficulty]++;
if(flags.includes('--include-comments')) summary.privateNotes=rows.map(r=>({
  date:new Date(r.at).toISOString().slice(0,10), difficulty:r.difficulty,
  selectionSignals:r.selected, comment:r.comment
}));
console.log(JSON.stringify(summary,null,2));
db.close();
