import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {checkedCues} from './draft.mjs';

const env=process.env;
export const speechEnabled=!!env.CINATRA_SPEECH&&existsSync(
  join(env.CINATRA_SPEECH,'vosk-model-small-ru-0.22','am','final.mdl'));
const error=(status,message)=>Object.assign(new Error(message),{status});
let busy=false;

// One local recognizer at a time. Never store or log transcripts.
export async function transcribe(dir,durationMs,res){
  if(!speechEnabled)throw error(503,'Модель речи не подключена. Загрузите субтитры.');
  if(busy)throw error(429,'Распознавание занято. Повторите через минуту.');
  if(res.destroyed)throw error(499,'Запрос отменён.');
  busy=true;
  try{
    return await new Promise((resolve,reject)=>{
      const child=spawn(env.SPEECH_PYTHON||env.PYTHON||'python3',[join(import.meta.dirname,'transcribe.py'),dir],
        {detached:true,stdio:['ignore','pipe','ignore']});
      const chunks=[];
      let size=0,aborted;
      const failure=error(502,'Не удалось распознать речь. Загрузите субтитры или повторите попытку.');
      function stop(reason){
        if(aborted)return;
        aborted=reason;
        if(child.pid){
          try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}
        }
      }
      const close=()=>stop(error(499,'Запрос отменён.'));
      const timeout=setTimeout(()=>stop(error(504,'Распознавание заняло больше двух минут. Попробуйте субтитры.')),120000);
      res.once('close',close);
      child.once('error',()=>{aborted=failure});
      child.stdout.on('data',chunk=>{
        size+=chunk.length;
        if(size>1024*1024)stop(failure);
        else chunks.push(chunk);
      });
      child.once('close',code=>{
        clearTimeout(timeout);
        res.off('close',close);
        if(aborted||code!==0)return reject(aborted||failure);
        try{
          const {cues,warning}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({cues:checkedCues(cues,durationMs),warning:String(warning||'').slice(0,300)});
        }catch{reject(failure)}
      });
    });
  }finally{busy=false}
}
