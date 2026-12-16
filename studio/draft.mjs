import {candidate} from './ranker.mjs';

// Small, explainable dictionary for the analyzer's fixed CLIP vocabulary.
// Free-text caption matches use the same normalization. No text leaves Node.
const groups=[
  'сияние сияния сиянием сиянию aurora','луна луны луной луну луне лунный лунная лунное moon lunar',
  'шторм шторма штормом ураган буря storm hurricane','молния молнии lightning',
  'горизонт горизонта горизонтом horizon','облака облаков облаками облако clouds cloud',
  'ночь ночью ночи ночной ночная ночных ночное night','земля земле землей землю земли earth',
  'огни огней огнями огням lights','город города городов городской городские city cities',
  'дракон дракона дракончик дракончика крылатое dragon','закат заката закате sunset',
  'поезд поезда паровоз локомотив train','багаж багажа чемодан чемоданы luggage suitcase',
  'лошади лошадь лошадей конь кони horse horses','собака собаки пес dog dogs','кошка кот кошки cat cats',
  'костюмах костюмы костюм costumes','лестница лестнице лестницы лестницу stairs ladder',
  'ручей ручья ручьем stream creek','горы горах гора горный mountain mountains','поле поля field',
  'крыша крыши крышами крышу roof roofs','станция станции станцией мкс iss station',
  'море океан океаном ocean sea','лес лесу леса forest','улица улице улицу street',
  'лицо лица лицом face','люди людей человека человек people','пейзаж пейзажа landscape',
  'мебель мебелью furniture','животные животных животное animals animal','планета планеты planet'
];
const aliases=new Map();
for(const line of groups){
  const words=line.split(' ');
  for(const word of words)aliases.set(word,words[0]);
}
const skip=new Set('для или про без под над от при после где мне еще кадр кадры сцену сцена сцены покажи видео ролик монтаж хочу сделай собери the and with'.split(' '));
// Compare common inflections conservatively. A short word or a proper
// name is safer left intact than reduced to a two-letter prefix.
function term(word){
  if(aliases.has(word))return aliases.get(word);
  if(!/^[а-я]{6,}$/.test(word))return word;
  return word.replace(/^([а-я]{4,}?)(?:ой|ый|ий|ые|ие|ое|ая|яя|ого|его|ому|ему|ыми|ими|ами|ями|ах|ях|ую|юю|а|у|е|ы|я|ю|и)$/,'$1');
}
function terms(text){
  return new Set((text.toLowerCase().replaceAll('ё','е').match(/[\p{L}\p{N}]+/gu)||[])
    .filter(w=>w.length>1&&!skip.has(w)).map(term));
}
function similarity(keys,phrase){
  if(!keys.size)return 0;
  const words=terms(phrase);
  let n=0;
  for(const k of keys)if(words.has(k))n++;
  return n/keys.size;
}
function expect(ok,message){
  if(!ok)throw Object.assign(new Error(message),{status:400});
}
export function checkedCues(cues,end){
  expect(Array.isArray(cues)&&cues.length<=500,'Нужно не больше 500 реплик.');
  let size=0;
  const clean=cues.map(c=>{
    const {startMs,endMs,text}=c??{};
    expect(Number.isInteger(startMs)&&Number.isInteger(endMs)&&startMs>=0&&endMs>startMs&&endMs<=end&&
      typeof text==='string'&&text.trim()&&text.length<=300,'Проверьте текст и границы реплик.');
    size+=Buffer.byteLength(text);
    return {startMs,endMs,text:text.replace(/\s+/g,' ').trim()};
  });
  expect(size<=256*1024,'Слишком много текста. Оставьте до 256 КиБ.');
  return clean.sort((a,b)=>a.startMs-b.startMs);
}

export function prepareDraft(job,clips,body){
  const {targetMs,style='balanced',locked=[],excluded=[],query='',cues=[],autoSpeech=false}=body;
  expect(Number.isInteger(targetMs)&&targetMs>=3000&&targetMs<=60000,'Задайте длительность от 3 до 60 секунд.');
  expect(['balanced','calm','dynamic'].includes(style),'Укажите темп.');
  expect(typeof query==='string'&&query.length<=120,'Сократите тему до 120 символов.');
  expect(typeof autoSpeech==='boolean','Укажите источник реплик.');
  const eligible=clips.filter(c=>Math.round((c.end-c.start)*1000)>=500);
  const ids=new Set(eligible.map(c=>c.id));
  expect(ids.size>=3,'Для черновика нужны хотя бы три сцены по полсекунды.');
  expect(Array.isArray(locked)&&locked.length<=3&&Array.isArray(excluded)&&ids.size-excluded.length>=3,
    'Оставьте хотя бы три доступные сцены и закрепите не более трёх.');
  for(const id of [...locked,...excluded])expect(ids.delete(id),'Проверьте закреплённые и исключённые сцены.');
  const brief=query.trim(), keys=terms(brief);
  // Vosk can miss syllables near the edges. Widen only the timing constraints,
  // keeping the actual cue for previews, SRT export and match attribution.
  const limit=Math.round(job.duration*1000),margin=autoSpeech?250:0;
  const lines=checkedCues(cues,limit).map(c=>({...c,weight:similarity(keys,c.text),
    left:Math.max(0,c.startMs-margin),right:Math.min(limit,c.endMs+margin)}));
  const full=id=>job.id+':'+id;
  const metadata=new Map();
  const candidates=eligible.map(c=>{
    const label=c.features?.label||c.title.replace(/^\d+\s*·\s*/,'');
    const start=Math.round(c.start*1000),end=Math.round(c.end*1000);
    const local=lines.filter(l=>l.left<end&&l.right>start);
    const byLabel=label==='Тема не определена'?0:similarity(keys,label);
    const relevance=Math.max(byLabel,...local.filter(l=>l.startMs<end&&l.endMs>start).map(l=>l.weight));
    metadata.set(full(c.id),{c,label,start,local,byLabel});
    return {...candidate(job,c,'feed'),label,relevance,motion:Math.min(1,Math.max(0,c.features?.motion||0)),
      cues:local.map(l=>({inMs:l.left-start,outMs:l.right-start,focus:l.weight>0&&l.weight>=relevance}))};
  });
  const payload={targetMs,style,locked:locked.map(full),excluded:excluded.map(full),candidates};
  function describe(result){
    let best=0;
    const items=result.items.map(item=>{
      const {c,label,start,local,byLabel}=metadata.get(item.id);
      const from=start+item.inMs,to=start+item.outMs;
      const overlap=l=>Math.min(l.endMs,to)-Math.max(l.startMs,from);
      const line=local.filter(l=>overlap(l)>0).sort((a,b)=>b.weight-a.weight||overlap(b)-overlap(a))[0];
      const weight=Math.max(byLabel,line?.weight||0);
      best=Math.max(best,weight);
      const match=weight>0?(byLabel>=weight?label:line.text):'';
      const reason=weight?item.reason:item.reason.replace(/^(Закреплено · )?(?:Совпадение с заданием|Частичное совпадение) · /,'$1');
      return {...item,id:c.id,reason,match,excerpt:line?.text||''};
    });
    const warning=[];
    if(brief&&!best)warning.push('В выбранных отрезках нет совпадений по теме. Учтены темп и качество сцен.');
    else if(best&&best<1)warning.push('По теме есть только частичные совпадения.');
    if(lines.length&&!items.some(item=>item.excerpt))warning.push('В монтаж не попала ни одна реплика. Попробуйте увеличить длительность.');
    if(result.durationMs<targetMs)warning.push('Три доступные сцены короче задания. Собрано '+(result.durationMs/1000).toLocaleString('ru')+' с.');
    return {engine:result.engine,items,targetMs,durationMs:result.durationMs,matched:best>0,query:brief,warning:warning.join(' ')};
  }
  return {payload,describe};
}
