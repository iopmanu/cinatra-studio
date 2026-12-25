// Index projection only. Java owns the identity rules and source row order.
// Existing links still use their original keys. Locally, prefer the member
// that has a release so receipts, votes and rights checks use the same key.
export function createMovieKeys(publicTitles={}) {
  let index=new Map();
  const id=key=>index.get(key)?.id??key;
  const members=key=>index.get(key)?.members??[key];
  const film=key=>typeof key==='string'&&key.startsWith('movie:')?'movie:'+id(key.slice(6)):key;
  const films=key=>typeof key==='string'&&key.startsWith('movie:')?
    members(key.slice(6)).map(k=>'movie:'+k):[key];
  function install(groups,count) {
    const next=new Map();
    if(!Array.isArray(groups)||groups.length>count)throw Error('Invalid alias table');
    for(const group of groups){
      if(!Array.isArray(group)||group.length<2)throw Error('Invalid alias group');
      const sources=group.filter(key=>Object.hasOwn(publicTitles,key));
      if(sources.length>1)throw Error('Conflicting published sources for one title');
      const row={id:sources[0]??group[0],members:Object.freeze([...group])};
      for(const key of group){
        if(typeof key!=='string'||!(/^[1-9]\d{0,9}$/).test(key)||next.has(key))
          throw Error('Invalid movie key');
        next.set(key,row);
      }
    }
    if(next.size-groups.length!==count)throw Error('Alias table does not match catalog');
    index=next;
  }
  function recent(rows) {
    if(!index.size)return rows;
    const seen=new Set();
    return rows.flatMap(row=>{
      const key=id(row.id);
      if(seen.has(key))return [];
      seen.add(key);
      return [{...row,id:key}];
    });
  }
  return {id,members,film,films,install,recent};
}
