'use strict';

// This page is a private worksheet. There are no network requests or analytics.
const $ = id => document.getElementById(id);
const key = 'cinatra.localPilot.v1';
const checks = {
  automatic: 'Одна новая загрузка дала минимум три разные сцены с оценками?',
  played: 'Участник воспроизвёл и выбрал три разных плана из исходного ролика?',
  matches: 'Все три интервала в файле совпали с выбором без ручной разметки?'
};
const tasks = [
  'Выберите знакомый фильм. Покажите сервису, хотели бы вы видеть похожее кино.',
  'Подберите следующий фильм на вечер. Как вы определите, повлияло ли ваше предыдущее действие на варианты?',
  'Найдите картину, для которой можно посмотреть отрывок. Посмотрите его и покажите, как бы вы изменили дальнейшую подборку, если бы захотели.',
  'Представьте, что следы просмотра клипов нужно убрать, а решение по фильму оставить. Сначала объясните последствия выбранного действия. Затем проверьте результат.'
];
const viewerFields = {
  status:'Статус задания', expected:'Чего ожидал участник', observed:'Действие и результат', difficulty:'Затруднение или подсказка'
};
const states = ['Самостоятельно','С помощью','Остановился','Пропущено'];
const columns = ['session_code','consent','scenario','elapsed_sec','distinct_clips','valid_csv',
  'completed_without_help','where_stuck','help_given','paraphrased_feedback','proposed_change','retest'];
const textFields = {
  where_stuck: 'Затруднение', help_given: 'Подсказка', paraphrased_feedback: 'Отзыв',
  proposed_change: 'Предложение', retest: 'Повторная проверка'
};
const answers = {yes:'Да', no:'Нет', unknown:'Не проверено'};

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function addField(parent, name, title, options) {
  const label = element('label', title);
  const field = element(options ? 'select' : 'textarea');
  field.dataset.key = name;
  if (options) {
    field.add(new Option('Выберите ответ', ''));
    for (const [value, description] of Object.entries(options)) field.add(new Option(description,value));
  } else {
    field.rows = 2;
    field.maxLength = 1400;
  }
  label.append(field);
  parent.append(label);
}
for (const [name, title] of Object.entries(checks)) addField($('checks'), name, title, answers);
tasks.forEach((question, index) => {
  const card = element('section');
  card.className = 'card';
  const label = element('div', 'Задание ' + (index+1) + ' из ' + tasks.length);
  label.className = 'label';
  const fields = element('div');
  fields.className = 'fields';
  for (const [name, title] of Object.entries(viewerFields)) {
    addField(fields, 'task'+index+name, title, name==='status' ? Object.fromEntries(states.map(s=>[s,s])) : null);
  }
  card.append(label,element('blockquote',question),fields);
  $('viewerTasks').append(card);
});

function restore() {
  try {
    const value = JSON.parse(sessionStorage.getItem(key));
    if (value?.consent && value.form && ['editor','review','locked','viewer','done'].includes(value.step)) return value;
  } catch { $('storage').hidden = false; }
  return null;
}
let session = restore();
let fileVersion = 0;
const inputs = [...document.querySelectorAll('[data-key]')];

function save() {
  try {
    if (session) sessionStorage.setItem(key,JSON.stringify(session));
    else sessionStorage.removeItem(key);
    $('storage').hidden = true;
  } catch { $('storage').hidden = false; }
}
const stamp = ms => [Math.floor(ms / 60000),Math.floor(ms / 1000) % 60].map(n=>String(n).padStart(2,'0')).join(':');
function elapsed() {
  return session.clockMs + (session.runningSince ? Math.max(0,Date.now()-session.runningSince) : 0);
}
function tick() {
  if (session?.step === 'editor') $('time').textContent = stamp(elapsed());
}
setInterval(tick,250);
function showTime() {
  const running = !!session.runningSince;
  $('clockState').textContent = running ? 'Идёт попытка' : session.started ? 'Пауза' : 'Готов к старту';
  $('toggle').textContent = running ? 'Пауза' : session.started ? 'Продолжить' : 'Старт';
  $('stop').disabled = !session.started;
  $('observation').hidden = !session.started;
  tick();
}
function pause() {
  session.clockMs = elapsed();
  session.runningSince = null;
}
$('consent').onchange = () => { $('prepare').disabled = !$('consent').checked; };
$('prepare').onclick = () => {
  if (!$('consent').checked || session) return;
  const code = 'E-'+crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8,'0').toUpperCase();
  session = {code, consent:true, step:'editor', form:{}, started:false, runningSince:null, clockMs:0, file:null};
  go('editor');
};
$('toggle').onclick = () => {
  if (session.runningSince) pause();
  else {
    session.runningSince = Date.now();
    session.started = true;
  }
  save();
  showTime();
};
$('stop').onclick = () => {
  if (!session.started) return;
  pause();
  go('review');
};
$('hint').onclick = () => {
  const node = $('help');
  const prefix = (node.value ? '\n' : '') + '[' + stamp(elapsed()) + '] ';
  if (node.value.length + prefix.length <= node.maxLength) {
    node.value += prefix;
    node.dispatchEvent(new Event('input'));
  }
  node.focus();
};

// Match the small, machine-produced export. Never retain arbitrary cell text or the filename.
function verify(text) {
  const fail = reason => ({state:'invalid', reason});
  const lines = text.replace(/^\uFEFF/,'').trim().split(/\r\n|\r|\n/);
  const cells = line => line.split(',').map(x=>x.trim().replace(/^"([^"]*)"$/, '$1'));
  if (cells(lines[0]).join(',') !== 'clip_id,start_sec,end_sec,score_100') {
    return fail('Нужны колонки clip_id, start_sec, end_sec, score_100 в таком порядке. Выберите CSV из студии.');
  }
  if (lines.length !== 4) return fail('Ожидаются три строки данных. В файле их ' + (lines.length-1) + '.');
  const rows = [], ids = new Set(), times = new Set();
  for (let index = 1; index <= 3; index++) {
    const row = cells(lines[index]);
    const error = msg => fail('Строка ' + (index+1) + '. ' + msg);
    if (row.length !== 4) return error('Нужны четыре поля через запятую.');
    const [id, start, end, score] = row;
    if (!/^c\d{1,4}$/.test(id) || Number(id.slice(1)) === 0) return error('Проверьте код сцены, например c01.');
    const key = Number(id.slice(1));
    if (ids.has(key)) return error('Код сцены повторяется.');
    if (![start,end].every(x=>/^\d{1,3}(\.\d{1,3})?$/.test(x)) || !(+start < +end && +end <= 60)) {
      return error('Начало должно быть от 0 с, конец позже начала и не более 60 с. Доли секунды указываются через точку.');
    }
    const interval = Number(start)+'-'+Number(end);
    if (times.has(interval)) return error('Интервал уже встречался у другой сцены.');
    if (!/^\d{1,3}$/.test(score) || +score > 100) return error('Балл должен быть целым числом от 0 до 100.');
    ids.add(key);
    times.add(interval);
    rows.push({clip_id:id, start_sec:+start, end_sec:+end, score_100:+score});
  }
  return {state:'valid', rows};
}
function verdict() {
  const file = session.file;
  $('verdict').textContent = file?.state === 'valid' ? 'Три строки, разные сцены и интервалы. Формат верный.'
    : file?.state === 'missing' ? 'Файл не получен. Зафиксируйте, на чём остановился участник.' : file?.reason || '';
  $('verdict').classList.toggle('warning',file?.state==='invalid');
  $('clipTable').hidden = file?.state !== 'valid';
  $('countField').hidden = !file || file.state === 'valid';
  $('rows').replaceChildren();
  for (const row of file?.rows || []) {
    const tr = $('rows').insertRow();
    for (const col of Object.values(row)) tr.insertCell().textContent = col;
  }
}
function setFile(file) {
  session.file = file;
  // A human confirmation is only meaningful for the particular file they saw.
  delete session.form.matches;
  inputs.find(i=>i.dataset.key==='matches').value='';
  save();
  verdict();
  readiness();
}
$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file) return;
  const version = ++fileVersion;
  $('file').value='';
  setFile(null);
  let result;
  try {
    result = file.size > 16384 ? {state:'invalid',reason:'Выберите CSV до 16 КБ с тремя строками.'} : verify(await file.text());
  } catch { result = {state:'invalid',reason:'Не удалось прочитать файл. Выберите CSV заново.'}; }
  if (session?.step === 'review' && version === fileVersion) setFile(result);
};
$('noFile').onclick = () => {
  fileVersion++;
  setFile({state:'missing'});
};

function assessment() {
  const f = session.form;
  const valid = session.file?.state === 'valid';
  const helped = f.assisted==='yes' || !!f.help_given?.trim();
  const passed = valid && Object.keys(checks).every(k=>f[k]==='yes');
  const incomplete = valid && Object.keys(checks).some(k=>f[k]==='unknown') && !Object.keys(checks).some(k=>f[k]==='no');
  const outcome = passed ? (helped ? 'Задача выполнена с помощью' : 'Задача выполнена самостоятельно')
    : incomplete ? 'Недостаточно наблюдений для вывода' : 'Выполнение задачи не подтверждено';
  return {valid, helped, passed, outcome, incomplete};
}
function readiness() {
  const f = session.form;
  const {valid,helped,passed,outcome} = assessment();
  let issue = '';
  if (!session.file) issue = 'Выберите файл или отметьте его отсутствие.';
  else if (!valid && f.distinct && !/^(?:[0-9]|1[0-2])$/.test(f.distinct)) issue = 'Введите количество выбранных сцен от 0 до 12.';
  else if (f.wait && (!/^\d+$/.test(f.wait) || Number(f.wait)>Math.ceil(session.clockMs/1000))) issue = 'Укажите целые секунды ожидания в пределах попытки.';
  else if (Object.keys(checks).some(k=>!f[k])) issue = 'Ответьте на вопросы проверки. Для пропущенных наблюдений выберите «Не проверено».';
  else if (session.file.state==='missing' && f.matches==='yes') issue = 'Без файла нельзя подтвердить интервалы. Исправьте ответ проверки.';
  else if (!f.assisted) issue = 'Отметьте, была ли помощь.';
  else if (helped && !f.help_given?.replace(/\[\d+:\d{2}\]/g,'').trim()) issue = 'Запишите, какую подсказку получил участник.';
  $('lockEditor').disabled = !!issue;
  $('outcome').textContent = issue || outcome;
  $('outcome').classList.toggle('warning',!issue && !passed);
}
for (const field of inputs) {
  field.oninput = () => {
    if (!session) return;
    const name = field.dataset.key;
    session.form[name] = field.value;
    for (const other of inputs) if (other!==field && other.dataset.key===name) other.value=field.value;
    if (session.form.help_given?.trim()) {
      session.form.assisted='yes';
      $('assisted').value='yes';
    }
    if (session.step==='review') readiness();
    save();
  };
}
function editorReport() {
  const {valid,helped,passed,incomplete,outcome} = assessment();
  const f = session.form;
  const record = {
    session_code:session.code, consent:'yes', scenario:'editor', elapsed_sec:Math.floor(session.clockMs/1000),
    distinct_clips:valid ? 3 : f.distinct || '', valid_csv:valid ? 'yes':'no',
    completed_without_help:incomplete && !helped ? '' : passed && !helped ? 'yes':'no'
  };
  for (const name of Object.keys(textFields)) record[name] = (f[name] || '').trim();
  return {
    record, outcome, assisted:helped,
    analysis_wait_sec:f.wait ? +f.wait : null,
    confirmation:Object.fromEntries(Object.keys(checks).map(k=>[k,f[k]])),
    file:session.file
  };
}
$('lockEditor').onclick = () => {
  if ($('lockEditor').disabled) return;
  session.editor = editorReport();
  go('locked');
};
$('viewerConsent').onchange = () => { $('beginViewer').disabled = !$('viewerConsent').checked; };
$('beginViewer').onclick = () => {
  if (!$('viewerConsent').checked || session.step !== 'locked') return;
  session.viewerStarted = new Date().toISOString();
  go('viewer');
};
$('skipViewer').onclick = () => go('done');
function viewerReport() {
  if (!session.viewerStarted) return null;
  const f = session.form;
  return {
    consent:true, started_at:session.viewerStarted, ended_at:session.viewerEnded || null,
    device:f.device || '', initial_state:f.initial || '',
    tasks:tasks.map((question,i)=>({
      question,...Object.fromEntries(Object.keys(viewerFields).map(k=>[k,f['task'+i+k] || '']))
    })),
    facts:f.viewerFacts || '', interpretation:f.interpretation || '', change_and_retest:f.next || ''
  };
}
$('finishViewer').onclick = () => {
  if (tasks.some((_,i)=>!session.form['task'+i+'status'])) {
    $('viewerStatus').textContent = 'Укажите статус для каждого задания. Для пропущенных выберите «Пропущено».';
    return;
  }
  session.viewerEnded = new Date().toISOString();
  go('done');
  downloadJson();
};

function download(type, extension, text) {
  const url = URL.createObjectURL(new Blob([text],{type:type+';charset=utf-8'}));
  const a = element('a');
  a.href=url;
  a.download='cinatra-'+session.code+'.'+extension;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}
function csvCell(value) {
  // Spreadsheet programs may treat untrusted notes as formulas, even in quoted cells.
  const text = String(value);
  const safe = /^[\s\uFEFF]*[=+\-@]/.test(text) ? "'"+text : text;
  return '"' + safe.replaceAll('"','""') + '"';
}
$('exportEditor').onclick = () => {
  download('text/csv','csv',columns.join(',')+'\r\n'+columns.map(k=>csvCell(session.editor.record[k])).join(',')+'\r\n');
};
function downloadJson() {
  download('application/json','json',JSON.stringify({
    schema:'cinatra-pilot-v1',editor:session.editor,viewer:viewerReport()
  },null,2));
}
$('exportJson').onclick = downloadJson;
function report() {
  const editor = session.editor;
  $('totalTime').textContent = stamp(session.clockMs);
  $('summary').textContent = editor.outcome;
  const file = editor.file.state==='valid' ? 'Три корректные строки в CSV.' : editor.file.reason || 'Файл не получен.';
  $('detail').textContent = file + ' ' + (editor.assisted ? 'Была подсказка.' : 'Без подсказок.')
    + (session.viewerEnded ? ' Задания зрителя зафиксированы в JSON.' : session.step==='done' ? 'Задания зрителя пропущены.' : '');
  const list = $('snapshot');
  list.replaceChildren();
  function entry(key,value) {
    list.append(element('dt',key), element('dd',value || '—'));
  }
  for (const [k,v] of Object.entries(checks)) entry(v,answers[editor.confirmation[k]]);
  entry('Ожидание анализа',editor.analysis_wait_sec===null ? '' : editor.analysis_wait_sec+' с');
  for (const [k,v] of Object.entries(textFields)) entry(v,editor.record[k]);
}
function draw() {
  const step = session?.step || 'intro';
  const titles = {
    intro:'Сессия с редактором',editor:'Три сцены для промо',review:'Проверка попытки · '+stamp(session?.clockMs || 0),
    locked:'Результат редактора',viewer:'Сессия со зрителем',done:'Сессия завершена'
  };
  $('heading').textContent = titles[step];
  $('code').textContent = session?.code || '';
  $('reset').hidden = !session;
  const index = {intro:0,editor:1,review:2,locked:2,viewer:3,done:4}[step];
  [...$('path').children].forEach((li,i)=>{
    li.classList.toggle('done', i<index && !(i===3 && !session?.viewerStarted));
    if (index===i) li.setAttribute('aria-current','step');
    else li.removeAttribute('aria-current');
  });
  for (const id of ['intro','editor','review','viewer']) $(id).hidden=step!==id;
  $('result').hidden = !session?.editor;
  $('viewerIntro').hidden = step!=='locked';
  if (!session) return;
  for (const field of inputs) field.value=session.form[field.dataset.key] || '';
  if (step==='editor') showTime();
  if (step==='review') {
    verdict();
    readiness();
  }
  if (session.editor) report();
}
function go(step) {
  session.step = step;
  save();
  draw();
  $('heading').focus();
  window.scrollTo(0,0);
}
$('reset').onclick = () => $('confirm').showModal();
$('cancel').onclick = () => $('confirm').close();
$('erase').onclick = () => {
  fileVersion++;
  session=null;
  save();
  $('confirm').close();
  for (const field of inputs) field.value='';
  $('consent').checked=$('viewerConsent').checked=false;
  $('prepare').disabled=$('beginViewer').disabled=true;
  $('snapshot').replaceChildren();
  $('rows').replaceChildren();
  for (const id of ['summary','detail','viewerStatus','verdict','outcome','totalTime']) $(id).textContent='';
  draw();
  $('heading').focus();
  window.scrollTo(0,0);
};
draw();
