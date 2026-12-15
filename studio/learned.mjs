import {MAX_MOVIE_SIGNALS} from './catalog.mjs';

const DAY=86400;
const examples={
  animation:['1','588','364','595','2355','4886'],
  thriller:['47','50','593','457','1617','4226']
};

// This read-only experiment compares the same explicit votes with and without
// aggregate time bounds. It never reads clip events or changes the live profile.
export function createOrderPreview(db,client,clock=Date.now){
  const recent=db.prepare(`SELECT movie AS id,weight,at FROM opinions
    WHERE owner=? AND weight IN (-1,1) AND at>? AND at<=?
    ORDER BY at DESC,rowid DESC LIMIT ?`);

  return async function preview(owner,params){
    const profile=params.get('profile')??'mine';
    if(params.size>1||(params.size&&!params.has('profile'))||
       (profile!=='mine'&&!Object.hasOwn(examples,profile))){
      throw Object.assign(new Error('Выберите профиль рекомендаций.'),{status:400});
    }
    let signals,ageSeconds,gapSeconds;
    if(profile==='mine'){
      const now=clock();
      const rows=recent.all(owner,now-7*DAY*1000,now,MAX_MOVIE_SIGNALS);
      if(!rows.length)return {profile,policy:'cold',signals:0,pool:0,ranked:[],baseline:[]};
      signals=rows.map(({id,weight})=>({id,weight}));
      ageSeconds=Math.floor((now-rows.at(-1).at)/1000);
      gapSeconds=Math.floor((now-rows[0].at)/1000);
    }else{
      // The illustrative ratings run newest first, one day apart.
      signals=examples[profile].map(id=>({id,weight:1}));
      ageSeconds=signals.length*DAY;
      gapSeconds=DAY;
    }
    const [ranked,baseline]=await Promise.all([
      client.learned({signals,ageSeconds,gapSeconds}),client.learned({signals})
    ]);
    // A card's embedded rank is its position before the optional second pass.
    const original=new Map(baseline.items.map(({rank,movie})=>[movie.id,rank]));
    if(ranked.pool!==baseline.pool||ranked.items.some(({movie})=>
      original.get(movie.id)!==(movie.rank<=baseline.items.length?movie.rank:undefined))){
      throw Object.assign(new Error('Не удалось сравнить подборки. Обновите страницу.'),{status:503});
    }
    return {profile,policy:ranked.policy,signals:signals.length,pool:ranked.pool,
      ranked:ranked.items,baseline:baseline.items};
  };
}
