'use strict';

// Both inputs are on the source timeline, in milliseconds. The order of cuts
// is the order of playback. Gaps, reversals and replays are real edits.
window.retimeCaptions = function retimeCaptions(cues, cuts) {
  const runs = [];
  for (const {startMs, endMs} of cuts) {
    if (endMs <= startMs) continue;
    const last = runs[runs.length - 1];
    // Join only contiguous source ranges, before counting partial captions.
    if (last && last.endMs === startMs) last.endMs = endMs;
    else runs.push({startMs, endMs});
  }
  const result = [];
  let offset = 0, partialCount = 0;
  for (const run of runs) {
    for (const cue of cues) {
      const start = Math.max(cue.startMs, run.startMs);
      const end = Math.min(cue.endMs, run.endMs);
      if (end <= start) continue;
      if (start > cue.startMs || end < cue.endMs) partialCount++;
      result.push({
        startMs: offset + start - run.startMs,
        endMs: offset + end - run.startMs,
        text: cue.text
      });
    }
    offset += run.endMs - run.startMs;
  }
  // Stable sort preserves the input order for simultaneous speakers.
  result.sort((a,b) => a.startMs - b.startMs);
  return {cues: result, partialCount};
};
