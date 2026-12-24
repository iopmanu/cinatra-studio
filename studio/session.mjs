import {createHash, randomBytes} from 'node:crypto';

const digest=value=>createHash('sha256').update(value).digest('hex');
const failure=(status,message)=>{throw Object.assign(new Error(message),{status})};

// Embedded previews have a separate browser partition per top-level site.
// The profile tag guards pending retries. It is never accepted as a login.
export function session(req,res){
  const h=req.headers,cookies=h.cookie||'';
  const direct=cookies.match(/(?:^|;\s*)cinatra=([a-f0-9]{48})(?:;|$)/)?.[1];
  const embedded=cookies.match(/(?:^|;\s*)__Host-cinatra-frame=([a-f0-9]{48})(?:;|$)/)?.[1];
  const frame=!direct&&(!!embedded||['iframe','frame'].includes(h['sec-fetch-dest'])||h['x-feed-embed']==='1');
  const token=direct||embedded||randomBytes(24).toString('hex');
  const owner=digest(token),tag=digest('feed:'+owner).slice(0,24);
  const guard=h['x-feed-profile'];
  if(guard&&guard!=='current'&&tag!==guard)failure(409,'Профиль изменился. Перезагрузите страницу.');
  // Renew on writes as well: a seven-day hide on an older profile still lasts seven days.
  if(!direct&&!embedded||!['GET','HEAD'].includes(req.method)){
    const tls=h['x-forwarded-proto']?.split(',')[0].trim()==='https'||req.socket?.encrypted;
    const name=frame?'__Host-cinatra-frame':'cinatra';
    const flags=frame?'SameSite=None; Secure; Partitioned':'SameSite=Lax'+(tls?'; Secure':'');
    res.setHeader('set-cookie',name+'='+token+'; HttpOnly; Path=/; Max-Age=604800; '+flags);
  }
  if(guard){
    if(!direct&&!embedded)failure(428,'Для сохранения ленты разрешите cookie или откройте её в отдельном окне.');
    res.setHeader('x-feed-profile',tag);
  }
  return owner;
}
