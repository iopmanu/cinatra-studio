import {allows} from './visibility.mjs';

export const eventTypes=new Set(['open','finish','select','deselect','download','dislike','undislike']);

export const MAX_MOVIE_SIGNALS=320;

// Only actual candidate sources can narrow the catalog. "catalog" is a fallback label.
const movieChannels=new Set(['ease','collaborative','genre','popular','discovery','neighbors',
  'returning','recent','forecast','focus','titles','playable','extension','extended','history']);
export function movieChannel(params){
  const channels=params.getAll('channel');
  if(!channels.length)return undefined;
  if(channels.length!==1||!movieChannels.has(channels[0])||params.getAll('q').some(q=>q.trim())){
    throw Object.assign(new Error('Выберите один источник фильмов и очистите поиск.'),{status:400});
  }
  return channels[0];
}

export function movieYears(params){
  const read=key=>{
    const values=params.getAll(key);
    if(!values.length)return undefined;
    if(values.length!==1||!/^[1-9]\d{3}$/.test(values[0]))
      throw Object.assign(new Error('Укажите год четырьмя цифрами.'),{status:400});
    return Number(values[0]);
  };
  const since=read('since'),until=read('until');
  if(since>until)throw Object.assign(new Error('Начальный год должен быть не позже конечного.'),{status:400});
  return {since,until};
}

// Project only authorized scene IDs. The core interprets the events.
export function observations(events,sources){
  return events.flatMap(({jobId,clipId,type})=>{
    const job=sources.get(jobId);
    // A later publication may grant access to a different subset of the same upload.
    return job?.sourceId&&allows(job,clipId)?[{id:jobId+':'+clipId,movieId:job.sourceId,type}]:[];
  });
}

export function activeSelections(rows,jobId){
  const decisions=new Map();
  for(const row of rows)
    if(row.jobId===jobId&&!decisions.has(row.clipId)&&['select','deselect','dislike','undislike'].includes(row.type))
      decisions.set(row.clipId,row.type);
  return [...decisions.values()].filter(v=>v==='select').length;
}
