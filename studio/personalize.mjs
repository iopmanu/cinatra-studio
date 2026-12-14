// Features from the movie are context; interaction signals remain per browser.
function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]*b[i]; aa += a[i]*a[i]; bb += b[i]*b[i];
  }
  return dot / (Math.sqrt(aa*bb) || 1);
}
function overlap(a, b) {
  if (!a?.length || !b?.length) return 0;
  return a.filter(g => b.includes(g)).length / new Set([...a, ...b]).size;
}
export const weights = {open: 0.3, finish: 0.65, select: 1, deselect: -0.35, download: 0.9};

// Rows are newest first. Keep one signal per type for affinity but count replays.
export function recentSignals(rows) {
  const signals=new Map();
  for (const row of rows) {
    const key=row.jobId+'/'+row.clipId+'/'+(row.type==='deselect'?'select':row.type);
    if (!signals.has(key)) signals.set(key,{...row,count:1});
    else signals.get(key).count++;
  }
  return [...signals.values()];
}

export function candidatesFor(job, clips, history, now=Date.now()) {
  const sourceScore = job.source?.score ?? 0.5;
  return clips.map(clip => {
    let seen=0, signal=0, mass=0;
    for (const event of history) {
      if (event.jobId === job.id && event.clip.id === clip.id) {
        // A finish pairs with an open. If the open fell out of the window, keep
        // the finish as evidence of at least one viewing.
        if (event.type === 'open' || event.type === 'finish') seen=Math.max(seen,event.count??1);
        continue;
      }
      // A one-week half-life and prior shrink weak evidence on a cold start.
      const w = weights[event.type] * 2**(-Math.max(0,now-event.at)/604800000);
      const sim = 0.5*cosine(clip.videoEmbedding,event.clip.videoEmbedding)
        + 0.2*cosine(clip.imageEmbedding,event.clip.imageEmbedding)
        + 0.3*cosine(clip.textEmbedding,event.clip.textEmbedding);
      const genres = overlap(job.source?.genres,event.source?.genres);
      const sameFilm = job.source?.id && job.source.id === event.source?.id;
      signal += w * (0.8*sim + 0.15*genres + (sameFilm ? 0.05 : 0));
      mass += Math.abs(w);
    }
    return {id:clip.id,start:clip.start,end:clip.end,
      appeal:clip.appeal,quality:clip.quality,sourceScore,seen,
      affinity:Math.max(-1,Math.min(1,signal/(mass+0.6)))};
  });
}
export async function requestRanking(url, candidates, mode) {
  const response = await fetch(url+'/rank', {method:'POST',
    body:JSON.stringify({mode,candidates}), headers:{'content-type':'application/json'},
    signal:AbortSignal.timeout(4000)});
  if (!response.ok) throw new Error('Ranking HTTP '+response.status);
  const data = await response.json(), ids=new Set(candidates.map(c=>c.id));
  if (!data.items?.length || !data.items.every(x=>ids.delete(x.id) && Number.isFinite(x.score)))
    throw new Error('Invalid ranking response');
  return data;
}
