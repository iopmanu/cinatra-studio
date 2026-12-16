// Hand-maintained translations for a small starter shelf. The full catalogue lives in Java.
const titles={
  34:'Бэйб',150:'Аполлон-13',594:'Белоснежка и семь гномов',608:'Фарго',1089:'Бешеные псы',
  3306:'Цирк',
  25750:'Шерлок-младший',
  3310:'Малыш',
  7074:'Навигатор',
  102747:'Каток',
  25769:'Пароходный Билл-младший',
  3629:'Золотая лихорадка',
  3833:'Мозг, который не мог умереть',
  2747:'Магазинчик ужасов',
  1924:'План 9 из открытого космоса',
  968:'Ночь живых мертвецов',
  2899:'Путешествия Гулливера',
  951:'Его девушка Пятница',
  911:'Шарада',
  1348:'Носферату',6433:'Человек с киноаппаратом',6987:'Кабинет доктора Калигари',
  7302:'Багдадский вор',8235:'Наконец в безопасности!',62383:'20 000 лье под водой',
  1:'История игрушек',2:'Джуманджи',6:'Схватка',32:'12 обезьян',47:'Семь',50:'Подозрительные лица',
  110:'Храброе сердце',111:'Таксист',231:'Тупой и ещё тупее',260:'Звёздные войны. Новая надежда',
  293:'Леон',296:'Криминальное чтиво',318:'Побег из Шоушенка',356:'Форрест Гамп',364:'Король Лев',
  380:'Правдивая ложь',457:'Беглец',480:'Парк юрского периода',527:'Список Шиндлера',541:'Бегущий по лезвию',
  587:'Привидение',589:'Терминатор 2. Судный день',593:'Молчание ягнят',595:'Красавица и Чудовище',
  750:'Доктор Стрейнджлав',780:'День независимости',858:'Крёстный отец',912:'Касабланка',
  1036:'Крепкий орешек',1097:'Инопланетянин',1136:'Монти Пайтон и Священный Грааль',
  1193:'Пролетая над гнездом кукушки',1196:'Звёздные войны. Империя наносит ответный удар',
  1197:'Принцесса-невеста',1198:'Индиана Джонс. В поисках утраченного ковчега',1199:'Бразилия',
  1200:'Чужие',1201:'Хороший, плохой, злой',1206:'Заводной апельсин',1208:'Апокалипсис сегодня',
  1210:'Звёздные войны. Возвращение джедая',1213:'Славные парни',1214:'Чужой',1219:'Психо',
  1220:'Братья Блюз',1221:'Крёстный отец 2',1222:'Цельнометаллическая оболочка',1225:'Амадей',
  1240:'Терминатор',1246:'Общество мёртвых поэтов',1270:'Назад в будущее',1527:'Пятый элемент',
  1580:'Люди в чёрном',1617:'Секреты Лос-Анджелеса',1682:'Шоу Трумана',1704:'Умница Уилл Хантинг',
  1721:'Титаник',2028:'Спасти рядового Райана',2324:'Жизнь прекрасна',2329:'Американская история Икс',
  2571:'Матрица',2572:'10 причин моей ненависти',2762:'Шестое чувство',2858:'Красота по-американски',
  2355:'Приключения Флика',2959:'Бойцовский клуб',2987:'Кто подставил кролика Роджера',49389:'Большое ограбление поезда',3022:'Генерал',3114:'История игрушек 2',
  3147:'Зелёная миля',3578:'Гладиатор',4226:'Помни',4306:'Шрек',4886:'Корпорация монстров',
  4973:'Амели',4993:'Властелин колец. Братство Кольца',4995:'Игры разума',5618:'Унесённые призраками',
  5952:'Властелин колец. Две крепости',6377:'В поисках Немо',6539:'Пираты Карибского моря. Проклятие Чёрной жемчужины',
  6874:'Убить Билла',7153:'Властелин колец. Возвращение короля',7361:'Вечное сияние чистого разума',
  7438:'Убить Билла 2',8368:'Гарри Поттер и узник Азкабана',8961:'Суперсемейка',27773:'Олдбой',
  32898:'Путешествие на Луну',33794:'Бэтмен. Начало',48516:'Отступники',57669:'Залечь на дно в Брюгге',
  58559:'Тёмный рыцарь',59315:'Железный человек',60069:'ВАЛЛ-И',68157:'Бесславные ублюдки',
  68358:'Звёздный путь',68954:'Вверх',72998:'Аватар',78499:'История игрушек 3',
  79132:'Начало',80834:'Синтел',82848:'Одна неделя',91529:'Тёмный рыцарь. Возрождение легенды',
  109374:'Отель «Гранд Будапешт»',109487:'Интерстеллар',112556:'Исчезнувшая',112852:'Стражи Галактики',
  140541:'Электрическая гостиница'
};
const normalized=s=>s.toLowerCase().replaceAll('ё','е').replace(/[^\p{L}\p{N}]/gu,'');
export const localized=m=>({...m,ruTitle:titles[m.id]??null});
export function aliasIds(query) {
  if(!/[а-яё]/i.test(query))return [];
  const q=normalized(query);
  if(!q)return [];
  return Object.entries(titles).filter(([,name])=>normalized(name).includes(q))
    .sort((a,b)=>Number(!normalized(a[1]).startsWith(q))-Number(!normalized(b[1]).startsWith(q))||a[1].length-b[1].length)
    .slice(0,100).map(([id])=>id);
}
export const eventTypes=new Set(['open','finish','select','deselect','download','dislike','undislike']);

export const MAX_MOVIE_SIGNALS=320;

// Only actual candidate sources can narrow the catalog. "catalog" is a fallback label.
const movieChannels=new Set(['ease','collaborative','genre','popular','discovery','neighbors',
  'returning','recent','forecast','focus','titles','playable','extension']);
export function movieChannel(params){
  const channels=params.getAll('channel');
  if(!channels.length)return undefined;
  if(channels.length!==1||!movieChannels.has(channels[0])||params.getAll('q').some(q=>q.trim())){
    throw Object.assign(new Error('Выберите один источник фильмов и очистите поиск.'),{status:400});
  }
  return channels[0];
}

// Project the last interaction with each scene into a single movie preference.
// Explicit movie decisions always win. Replaying one scene cannot stack evidence.
export function movieProfile(manual, events, sources){
  const result=manual.map(({id,weight})=>({id,weight,origin:'manual'}));
  const decided=new Set(result.map(m=>m.id)), scenes=new Map();
  for(const row of events){
    const id=sources.get(row.jobId);
    if(!id||decided.has(id))continue;
    const k=row.jobId+':'+row.clipId;
    if(!scenes.has(k))scenes.set(k,{id,passive:0});
    const s=scenes.get(k);
    if(['select','deselect','dislike','undislike'].includes(row.type))s.choice??=row.type;
    else s.passive=Math.max(s.passive,({open:.12,finish:.38,download:.58})[row.type]||0);
  }
  const votes=new Map();
  for(const {id,choice,passive} of scenes.values()){
    const v=choice==='dislike'?-.72:choice==='select' ? .7:passive;
    votes.set(id,(votes.get(id)||0)+v);
  }
  for(const [id,v] of votes)if(Math.abs(v)>.01)
    result.push({id,weight:Math.max(-.9,Math.min(.9,v)),origin:'clips'});
  return result.slice(0,MAX_MOVIE_SIGNALS);
}

export function activeSelections(rows,jobId){
  const decisions=new Map();
  for(const row of rows)
    if(row.jobId===jobId&&!decisions.has(row.clipId)&&['select','deselect','dislike','undislike'].includes(row.type))
      decisions.set(row.clipId,row.type);
  return [...decisions.values()].filter(v=>v==='select').length;
}
