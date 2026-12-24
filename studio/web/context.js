'use strict';

// The local File is never put in storage or sent on reattachment. Verify every
// block in order using the same part size as the initial server transfer.
async function matchesSource(file, check, current) {
  if (!check || !Number.isSafeInteger(check.partBytes) || check.partBytes<1 || check.partBytes>4*1024**2
    || !/^[a-f0-9]{64}$/.test(check.checksum) || file.size!==check.size || file.size>1024**3) return false;
  const count = Math.ceil(file.size/check.partBytes);
  if (count<1 || count>256) return false;
  const parts = new Uint8Array(count*32);
  for (let i=0; i<count; i++) {
    if (!current()) return false;
    const bytes = await file.slice(i*check.partBytes,(i+1)*check.partBytes).arrayBuffer();
    parts.set(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),i*32);
  }
  if (!current()) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',parts));
  return Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('')===check.checksum;
}

function createContextPlayer({$,stamp,range,showDialog,byTime}) {
  const dialog=$('viewContext'), video=$('contextVideo'), fileInput=$('contextFile');
  const message=$('contextMessage'), picker=$('contextPick');
  const tabs=[$('contextBefore'),$('contextFocus'),$('contextAfter')];
  const files=new Map();
  let source, clip, objectURL, neighbours, start, end, attempt=0;

  function resetPlayer() {
    video.onloadedmetadata=video.onerror=video.ontimeupdate=video.onplay=null;
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('poster');
    video.load();
    if (objectURL) URL.revokeObjectURL(objectURL);
    objectURL=null;
    $('contextFrame').hidden=$('contextNavigation').hidden=true;
    $('contextTime').textContent='';
    fileInput.value='';
  }
  function reset() {
    ++attempt;
    resetPlayer();
    picker.disabled=false;
    $('contextAttach').hidden=$('detach').hidden=true;
    message.textContent='';
  }
  function highlight(index) {
    tabs.forEach((tab,i)=>tab.setAttribute('aria-pressed', String(i===index)));
  }
  function cue(index) {
    if (!neighbours?.[index]) return;
    const part=neighbours[index];
    video.pause();
    video.poster=part.poster;
    video.src=part.src;
    $('contextTime').textContent=range(part);
    message.textContent='В примере доступны отдельные клипы. Между ними могут быть пропуски. Время указано от начала эпизода.';
    video.onerror=()=>{ if (video.error) message.textContent='Сцена недоступна. Выберите другую.'; };
    highlight(index);
  }
  function sample(clips) {
    const sorted = [...clips].sort(byTime);
    const i = sorted.findIndex(c=>c.id===clip.id);
    neighbours=[sorted[i-1],sorted[i],sorted[i+1]];
    tabs.forEach((tab,n)=>{tab.disabled=!neighbours[n];});
    $('contextFrame').hidden=$('contextNavigation').hidden=false;
    cue(1);
  }
  function attachPrompt(text='') {
    const supported = !!source?.sourceCheck && !!window.crypto?.subtle;
    $('contextAttach').hidden=!supported;
    $('detach').hidden=true;
    message.textContent=text || (!source?.sourceCheck
      ? 'Проверка исходника доступна для новых загрузок.'
      : !supported ? 'Для проверки файла откройте студию по HTTPS или локально на этом устройстве.' : '');
    picker.disabled=false;
  }
  function local(file) {
    resetPlayer();
    $('contextAttach').hidden=true;
    $('detach').hidden=false;
    $('contextFrame').hidden=false;
    message.textContent='Открываем файл на этом устройстве…';
    video.onerror=()=>{
      if (!video.error) return;
      resetPlayer();
      files.delete(source.id);
      attachPrompt('Браузер не смог открыть исходник. Попробуйте другой браузер или вернитесь к готовым сценам.');
    };
    video.onloadedmetadata=()=>{
      if (!Number.isFinite(video.duration) || clip.start>=video.duration || clip.end>video.duration+.5) {
        resetPlayer();
        files.delete(source.id);
        return attachPrompt('В этом браузере не удалось определить нужные границы сцены. Готовые клипы доступны в студии.');
      }
      start=Math.max(0,clip.start-5);
      end=Math.min(video.duration,clip.end+5);
      tabs[0].disabled=start>=clip.start;
      tabs[1].disabled=false;
      tabs[2].disabled=end<=clip.end;
      function mark() {
        const t=video.currentTime;
        highlight(t<clip.start?0:t<clip.end?1:2);
        $('contextTime').textContent=stamp(Math.min(t,end));
      }
      video.ontimeupdate=()=>{
        if (!video.paused && video.currentTime>=end) {
          video.pause();
          if (video.currentTime>end+.02) video.currentTime=end;
        }
        mark();
      };
      video.onplay=()=>{
        if (video.currentTime>=end-.04 || video.currentTime<start-.04) video.currentTime=start;
      };
      video.currentTime=start;
      mark();
      $('contextNavigation').hidden=false;
      message.textContent='Показываем до пяти секунд до и после сцены. Файл открыт только на вашем устройстве.';
    };
    objectURL=URL.createObjectURL(file);
    video.src=objectURL;
  }

  tabs.forEach((tab,index)=>{
    tab.onclick=()=>{
      if (neighbours) return cue(index);
      video.currentTime=[start,clip.start,Math.min(clip.end,end)][index];
      highlight(index);
    };
  });
  dialog.onclose=()=>{
    if (!dialog.open) {
      reset();
      source=clip=neighbours=null;
    }
  };
  $('detach').onclick=()=>{
    files.delete(source.id);
    reset();
    attachPrompt();
    picker.focus();
  };
  picker.onclick=()=>fileInput.click();
  fileInput.onchange=async()=>{
    const file=fileInput.files[0];
    fileInput.value='';
    if (!file || !dialog.open || !source?.sourceCheck) return;
    const token=++attempt;
    const valid=()=>attempt===token && dialog.open;
    message.textContent='Проверяем исходник на устройстве…';
    picker.disabled=true;
    try {
      const matched=await matchesSource(file,source.sourceCheck,valid);
      if (!valid()) return;
      if (!matched) return attachPrompt('Файл отличается от загруженного. Выберите тот же исходник, чтобы таймкоды совпали.');
      files.set(source.id,file);
      local(file);
    } catch {
      if (valid()) attachPrompt('Не удалось проверить файл. Проверьте доступ к нему и выберите снова.');
    }
  };
  function open(project,item,clips) {
    reset();
    source=project;
    clip=item;
    neighbours=null;
    $('contextFilm').textContent=project.title;
    $('contextTitle').textContent=project.demo ? 'Соседние сцены' : 'Сцена в исходнике';
    $('contextWindow').textContent=clip.title+' · '+range(clip);
    showDialog('viewContext');
    dialog.scrollTop=0;
    if (project.demo) return sample(clips);
    const file=files.get(source.id);
    if (file) local(file);
    else attachPrompt();
  }
  function forget(id) {
    if (source?.id===id) { reset(); dialog.close(); }
    files.delete(id);
  }
  function reconcile(ids) {
    for (const id of files.keys()) if (!ids.has(id)) forget(id);
  }
  window.addEventListener('pagehide',()=>{ if (dialog.open) { reset(); dialog.close(); } });
  return {open,forget,reconcile,remember:(id,file)=>files.set(id,file)};
}
