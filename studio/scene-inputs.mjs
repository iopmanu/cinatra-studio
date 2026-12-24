// Prepare invariant feature rows without retaining a viewer, their grants,
// actions, hidden groups, scores or recommendations. All permissions and
// catalog metadata have already been resolved for this request.
import {publicExample} from './scene-index.mjs';
import {filmKey,visibleScenes} from './visibility.mjs';

export function createSceneInputs(load,candidate){
  const examples=new WeakMap();
  let mounted;
  return function sceneInputs(jobs,mode,films,indexedScenes=0){
    let reusable=mode==='feed'&&indexedScenes>0;
    const chunks=[];
    for(const original of jobs){
      const film=films.get(original.sourceId);
      const analysis=load(original.id);
      const fixed=mode==='feed'&&indexedScenes>0&&publicExample(original)&&original.status==='ready';
      if(!fixed)reusable=false;
      const cached=fixed&&examples.get(original);
      if(cached&&cached.analysis===analysis&&cached.film===film){
        chunks.push(cached);
        continue;
      }
      const job=film?{...original,source:{...film,score:film.sourceScore}}:original;
      const rows=visibleScenes(job,analysis).map(c=>{
        const features=candidate(job,c,mode);
        if(fixed)Object.freeze(features);
        return {job,c,features};
      });
      const chunk={analysis,film,rows};
      if(fixed)examples.set(original,chunk);
      chunks.push(chunk);
    }
    // Object identity protects against reused IDs and replacement analyses.
    if(reusable&&mounted?.input.length===indexedScenes&&chunks.length===mounted.chunks.length
      &&chunks.every((chunk,i)=>chunk===mounted.chunks[i]))return mounted;
    const mapping=new Map(),models=new Set(),input=[],partCounts=new Map();
    for(const job of jobs)if(job.demo){
      const key=filmKey(job);
      partCounts.set(key,(partCounts.get(key)??0)+1);
    }
    for(const {analysis,rows} of chunks){
      models.add(analysis.engine);
      for(const row of rows){
        mapping.set(row.features.id,row);
        input.push(row.features);
      }
    }
    const result={mapping,models,input,partCounts};
    if(reusable&&input.length===indexedScenes&&input.length===mapping.size){
      Object.freeze(input);
      mounted={...result,chunks};
      return mounted;
    }
    return result;
  };
}
