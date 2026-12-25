// A reference to an official release is never an upload, publication or local clip.
import {createHash} from 'node:crypto';
import {validRelease,platform} from './web/release.js';

function validateIndex(index,rows) {
  const size=Object.keys(index.prototypes??{}).length;
  const vector=x=>Array.isArray(x)&&x.length===size+1&&x.some(v=>v!==0)
    &&x.every(v=>Number.isSafeInteger(v)&&Math.abs(v)<=30000);
  if(index.version!==1||size<1||size>64||!Object.values(index.prototypes).every(vector)
    ||Object.keys(index.entries??{}).length!==rows.length
    ||createHash('sha256').update(JSON.stringify(rows)).digest('hex')!==index.source)
    throw Error('Official scene index is stale or incomplete');
  for(const r of rows){
    const entry=index.entries[r.videoId];
    if(!Array.isArray(entry)||![2,3].includes(entry.length)||!Number.isSafeInteger(entry[0])
      ||entry[0]<=0||entry[0]>86400||typeof entry[1]!=='string'||entry[1].length>320
      ||(entry.length===3&&(!entry[1].trim()||!vector(entry[2]))))throw Error('Invalid scene descriptor');
  }
}

export function indexReleases(rows, index, rank, names={}, key=id=>id, related=new Set(), published={}) {
  if (!Array.isArray(rows)) throw new Error('Invalid official release directory');
  if (index) validateIndex(index,rows);
  const videos = new Set(), movies = new Map();
  for (const row of rows) {
    const {movieId, videoId, studio, title, site, slug} = row;
    if (typeof movieId !== 'string' || !/^[1-9]\d{0,9}$/.test(movieId)
        || !validRelease(row)
        || videos.has(videoId) || ![title, studio].every(s => typeof s === 'string' && s.trim() && s.length <= 320))
      throw new Error('Bad or duplicate official release');
    videos.add(videoId);
    if (!movies.has(movieId)) movies.set(movieId, []);
    const [seconds,caption]=index?.entries[videoId]??[];
    const name=names[videoId];
    movies.get(movieId).push({videoId,studio,title,...(site?{site,slug}:{}),...(seconds?{seconds}:{}),...(caption?{caption}:{}),
      ...(name?{name}:{}),...(related.has(videoId)?{related:true}:{})});
  }
  if(Object.entries(names).some(([id,name])=>!videos.has(id)||typeof name!=='string'
      ||!name.trim()||name!==name.trim()||name.length>160||/[<>\u0000-\u001f]/.test(name)))
    throw Error('Invalid translated scene label');
  if (movies.size > 4096) throw new Error('Too many titles in directory');
  async function order(ids, signals) {
    const result = new Map(ids.map(id=>[id,movies.get(key(id))??[]]));
    const votes = signals.map(({id,weight})=>({id,weight}));
    if(!index||!rank||!votes.some(s=>s.weight===1))return result;
    // A single request can score several films, but cannot change a film's
    // membership or presentation order. Never split a film between batches.
    const batches=[];
    let batch=[];
    for(const [id,group] of result){
      if(group.length<2||group.length>128||!group.every(s=>index.entries[s.videoId][2]))continue;
      if(batch.length+group.length>128){ batches.push(batch); batch=[]; }
      for(const [i,scene] of group.entries())batch.push({id,scene,plainRank:i+1});
    }
    if(batch.length)batches.push(batch);
    for(const batch of batches){
      const rows=batch.map(({scene})=>({id:scene.videoId,vector:index.entries[scene.videoId][2]}));
      let ordered;
      try { ordered=await rank({rows,votes,prototypes:index.prototypes}); }
      catch(err){
        // The optional description stage must not disable access to the directory.
        if(err?.status===503)continue;
        throw err;
      }
      if(ordered===null)continue;
      const byId=new Map(batch.map(x=>[x.scene.videoId,x]));
      const groups=new Map();
      for(const key of ordered){
        const entry=byId.get(key);
        if(!entry)throw Error('Unexpected scene descriptor');
        byId.delete(key);
        if(!groups.has(entry.id))groups.set(entry.id,[]);
        groups.get(entry.id).push({...entry.scene,plainRank:entry.plainRank});
      }
      if(byId.size)throw Error('Missing scene descriptor');
      for(const [id,group] of groups){
        if(group.some((s,i)=>s.plainRank!==i+1))result.set(id,group);
      }
    }
    return result;
  }
  return {
    order,filmCount: movies.size,
    sceneCount: videos.size,
    get: id => movies.get(key(id)) ?? [],
    eligible: hidden => {
      const blocked = new Set(hidden.map(h => h.filmKey));
      return [...movies.keys()].filter(id => !blocked.has('movie:' + id));
    },
    annotate(page) {
      // Avoid sending every source to every viewer or mutating cached movie metadata.
      return {...page, officialTotal: movies.size, officialScenes: videos.size,
        items: page.items.map(m => {
          const id=key(m.id);
          const entries=movies.get(id);
          if (!entries) return m;
          const first=entries.find(scene=>!scene.site);
          // An early catalogue title can be a working title. Keep the source
          // intact for lookup and annotate only verified releases of the same year.
          const title=published[id];
          return {...m, officialCount:entries.length, officialPlatform:platform(entries),
            ...(title && title.year===m.year ? {publisherTitle:title.publisher}:{}),
            ...(first?{officialPreview:first.videoId}:{})};
        })};
    }
  };
}
