// Validate the entire catalogue before opening Studio's database or serving media.
export function readManifest(items){
  if(!Array.isArray(items)||items.length>145)throw new Error('Bad sample manifest');
  const samples=new Map();
  for(const m of items){
    const invalid=()=>{throw new Error('Invalid film manifest entry')};
    if(typeof m?.id!=='string'||!/^[a-z][a-z0-9-]{0,30}$/.test(m.id)||m.id==='demo'||samples.has(m.id)
       ||(m.groupId!=null&&(typeof m.groupId!=='string'||!/^[a-z][a-z0-9-]{0,30}$/.test(m.groupId)||m.sourceId!=null))
       ||(m.sourceId!=null&&(!['number','string'].includes(typeof m.sourceId)||!/^[1-9][0-9]{0,9}$/.test(m.sourceId)))
       ||![m.title,m.credit,m.url].every(x=>typeof x==='string'&&x.trim())
       ||(m.collection!=null&&m.collection!=='modern')
       ||(m.description!=null&&typeof m.description!=='string')
       ||(m.studioOnly!=null&&typeof m.studioOnly!=='boolean'))invalid();
    const url=URL.parse(m.url);
    if(!url||!m.url.startsWith('https://')||url.protocol!=='https:'||url.username||url.password)invalid();
    samples.set(m.id,{id:m.id,...(m.collection?{collection:m.collection}:{}),...(m.groupId?{groupId:m.groupId}:{}),title:m.title,description:m.description,studioOnly:m.studioOnly===true,
      sourceId:m.sourceId?String(m.sourceId):null,credit:m.credit,url:m.url,demo:true,status:'ready',progress:100});
  }
  return samples;
}
