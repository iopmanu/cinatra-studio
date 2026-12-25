// Only operator-provided examples are eligible for an offline index. Per-viewer
// grants, publications, uploads, filenames, notes and user events never enter it.
import {createHash} from 'node:crypto';

export const publicExample = job => job.demo === true && !job.private && !job.publication
  && !job.shared && !job.allowed && !job.studioOnly;

export function publicSnapshot(jobs, load, candidate) {
  const rows = [], offsets = new WeakMap(), seen = new Set();
  for (const job of jobs) {
    if (!publicExample(job))
      throw new Error('Only immutable demo jobs may be indexed');
    const analysis = load(job.id);
    for (const clip of analysis.clips) {
      const row = candidate(job, clip, 'feed');
      if (!row.image || !row.video || !row.text || seen.has(row.id) || offsets.has(clip))
        throw new Error('Missing or duplicate public scene features');
      seen.add(row.id);
      offsets.set(clip, {row: rows.length, id: row.id});
      rows.push(row);
    }
  }
  if (!rows.length || rows.length > 4096) throw new Error('Invalid index size');
  const bytes = Buffer.from(JSON.stringify({format: 1, rows}));
  return {bytes, handle: {revision: createHash('sha256').update(bytes).digest('hex'), size: rows.length, offsets}};
}

export function projectSelection(handle, candidates, originals) {
  const order = [], inline = [];
  for (const row of candidates) {
    // An upload cannot become a reference by reusing an example's id.
    const match = handle.offsets.get(originals.get(row));
    if (match && match.id === row.id) order.push(match.row);
    else { order.push(-1); inline.push(row); }
  }
  if (candidates.length === inline.length) return null;
  return {index: {revision: handle.revision, order}, candidates: inline};
}
