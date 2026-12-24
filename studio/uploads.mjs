// A transient, owner-scoped transfer. Only the final, flushed file may become
// a job. Completed jobs use the existing crash recovery and consent workflow.
import {createHash} from 'node:crypto';
import {statfsSync, unlinkSync, writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';

export const MAX_UPLOAD_BYTES=1024**3;
const CHUNK=4*1024**2,RESERVE=192*1024**2,IDLE=20*60*1000;

// Owner-only source reattachment. Commit the ordered block digests once, without
// keeping the source, the individual part hashes or a second copy of the movie.
const digest=bytes=>createHash('sha256').update(bytes).digest();
function signature(size,partBytes,parts){
  return {size,partBytes,checksum:digest(Buffer.concat(parts)).toString('hex')};
}
export function sourceSignature(bytes){
  const parts=[];
  for(let i=0;i<bytes.length;i+=CHUNK)parts.push(digest(bytes.subarray(i,i+CHUNK)));
  return signature(bytes.length,CHUNK,parts);
}

function requireValue(ok,status,message){
  if(!ok)throw Object.assign(new Error(message),{status});
}
function available(storage){
  const {bavail,bsize}=statfsSync(storage);
  return bavail*bsize;
}

export function createUploads({storage,metadata,accept,hasJob,readBody,checkCapacity,
                               clock=Date.now,disk=available,partBytes=CHUNK}){
  const sessions=new Map();
  function drop(entry){
    try{unlinkSync(entry.path)}catch(error){if(error.code!=='ENOENT')throw error}
    sessions.delete(entry.meta.id);
  }
  function expire(){
    for(const entry of sessions.values())if(!entry.busy&&entry.updated<=clock()-IDLE)drop(entry);
  }
  function find(owner,id){
    const entry=sessions.get(id);
    requireValue(entry&&entry.owner===owner&&!entry.cancelled,404,'Передача не найдена. Выберите файл заново.');
    return entry;
  }
  function status(entry){
    return {id:entry.meta.id,offset:entry.offset,size:entry.size,partBytes};
  }
  function ready(entry){
    requireValue(!entry.busy,409,'Предыдущая часть ещё записывается.');
    if(entry.updated<=clock()-IDLE){
      drop(entry);
      requireValue(false,410,'Время передачи истекло. Выберите файл заново.');
    }
  }
  function checkRoom(owner,size){
    expire();
    checkCapacity(owner);
    const current=[...sessions.values()];
    requireValue(current.length<4&&current.filter(e=>e.owner===owner).length<2,
      429,'Уже загружается несколько файлов. Завершите передачу или повторите позже.');
    const reserved=current.reduce((n,e)=>n+e.size-e.offset,0);
    requireValue(size+reserved+RESERVE<=disk(storage),507,'Недостаточно места для видео. Выберите файл меньшего размера.');
  }
  async function begin(owner,data){
    const size=data?.size;
    requireValue(Number.isSafeInteger(size)&&size>0,400,'Проверьте размер видео.');
    requireValue(size<=MAX_UPLOAD_BYTES,413,'Видео больше 1 ГиБ.');
    checkRoom(owner,size);
    const meta=await metadata(data);
    checkRoom(owner,size);
    const path=join(storage,'.incoming-'+meta.id);
    // The ID and path come exclusively from server-side job construction.
    writeFileSync(path,new Uint8Array(),{flag:'wx',mode:0o600});
    const entry={owner,path,meta,size,offset:0,updated:clock(),parts:[]};
    sessions.set(meta.id,entry);
    return status(entry);
  }
  async function put(owner,id,req){
    const entry=find(owner,id);
    ready(entry);
    requireValue(req.headers['content-type']==='application/octet-stream',415,'Нужна часть видео.');
    const match=/^bytes (\d{1,10})-(\d{1,10})\/(\d{1,10})$/.exec(req.headers['content-range']);
    requireValue(match&&Number(match[3])===entry.size,400,'Неверный диапазон загрузки.');
    const start=Number(match[1]),end=Number(match[2])+1;
    const replay=entry.last?.start===start;
    requireValue((replay||start===entry.offset)&&start<entry.size&&end===Math.min(start+partBytes,entry.size),
      409,'Части видео получены в неверном порядке.');
    entry.busy=true;
    try{
      const bytes=await readBody(req,end-start);
      requireValue(bytes.length===end-start,400,'Часть видео загружена не полностью.');
      const hash=digest(bytes);
      if(replay){
        requireValue(hash.equals(entry.last.hash),409,'Содержимое повторной загрузки изменилось.');
        return status(entry);
      }
      const file=await open(entry.path,'r+');
      try{
        let pos=0;
        while(pos<bytes.length){
          const {bytesWritten}=await file.write(bytes,pos,bytes.length-pos,start+pos);
          if(!bytesWritten)throw Error('Incomplete write');
          pos+=bytesWritten;
        }
        if(end===entry.size){
          requireValue((await file.stat()).size===entry.size,409,'Размер файла изменился.');
          await file.sync();
        }
      } finally{await file.close()}
      requireValue(!entry.cancelled,410,'Передача отменена.');
      entry.parts.push(hash);
      entry.last={start,hash};
      entry.offset=end;
      entry.updated=clock();
      return status(entry);
    } catch(error){
      if(error.code==='ENOSPC')requireValue(false,507,'Недостаточно места для видео.');
      throw error;
    } finally{
      entry.busy=false;
      if(entry.cancelled)drop(entry);
    }
  }
  function finish(owner,id){
    // A timeout after POST /api/jobs is safe to retry. A job belongs to the
    // same profile as the transfer and must be committed at most once.
    requireValue(typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id),400,'Проверьте номер передачи.');
    if(hasJob(owner,id))return {id};
    const entry=find(owner,id);
    ready(entry);
    requireValue(entry.offset===entry.size,409,'Дождитесь полной загрузки видео.');
    checkCapacity(owner);
    accept(owner,{...entry.meta,sourceCheck:signature(entry.size,partBytes,entry.parts)});
    sessions.delete(id);
    return {id};
  }
  function cancel(owner,id){
    const entry=find(owner,id);
    entry.cancelled=true;
    if(!entry.busy)drop(entry);
    return {ok:true};
  }
  return {begin,put,finish,cancel,expire};
}
