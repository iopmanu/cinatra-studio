// Usage: node library/export-scenes.mjs SHOWCASE DEMO_OR_DASH NEW_FILE.json
import {join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {candidate} from '../ranker.mjs';
import {readManifest} from '../manifest.mjs';
import {publicSnapshot} from '../scene-index.mjs';

const [library,demo,out] = process.argv.slice(2);
if (!library || !demo || !out || process.argv.length !== 5) throw new Error('Expected SHOWCASE DEMO_OR_DASH NEW_FILE.json');
const read = (...path) => JSON.parse(readFileSync(join(...path),'utf8'));
const jobs = [...readManifest(read(library,'manifest.json')).values()].filter(j=>!j.studioOnly);
if (demo !== '-') jobs.unshift({demo:true,id:'demo'});
const {bytes,handle} = publicSnapshot(jobs,id=>read(id==='demo'?demo:join(library,id),'analysis.json'),candidate);
writeFileSync(out,bytes,{flag:'wx',mode:0o600});
console.log(JSON.stringify({revision:handle.revision, rows:handle.size, bytes:bytes.length}));
