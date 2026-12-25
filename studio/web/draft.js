'use strict';

// A proposal is transient. Session storage only ever sees the manual undo snapshot
// (clip IDs and cut bounds). Neither generating nor applying a cut sends watch events.
function createDraftEditor({$, el, thumbnail, icon, pathFor, request, showDialog, confirmAction,
  speak, training, selection, promoEditor, drawSelection, excludedByEditor}) {
  const dialog = $('draft'), form = $('draftForm'), cards = $('draftCards');
  const entry = new URLSearchParams(location.search);
  let first = true, job, clips, undo, pending, proposal, settings;
  let cues = [], autoSpeech = false, rejected = [], locked = new Set(), active, version = 0, speech = false;
  const styles = {balanced:'Баланс', dynamic:'Динамично', calm:'Спокойно'};
  const title = clip => clip.title.replace(/^\s*\d+\s*[·.—-]\s*/, '');
  const duration = clip => Math.round((clip.end-clip.start)*1000);
  const plural = (n, words) => words[{one:0,few:1,many:2}[new Intl.PluralRules('ru').select(n)] ?? 2];
  const sec = ms => (ms/1000).toLocaleString('ru-RU',{maximumFractionDigits:3})+' с';
  const pad = n => String(n).padStart(2,'0');
  const time = (ms, withHours=false) => (ms>=3600000||withHours ? pad(Math.floor(ms/3600000))+':' : '')+
    pad(Math.floor(ms/60000)%60)+':'+pad(Math.floor(ms/1000)%60)+'.'+String(ms%1000).padStart(3,'0');
  const srtTime = ms => time(ms,true).replace('.',',');
  const undoKey = id => 'draft-undo/'+id;
  const validCuts = items => Array.isArray(items) && items.length > 0 && items.length <= 12
    && items.every(c => c && clips.has(c.id) && Number.isInteger(c.inMs) && Number.isInteger(c.outMs)
      && c.inMs>=0 && c.outMs<=duration(clips.get(c.id)) && c.outMs-c.inMs>=500)
    && new Set(items.map(c => c.id)).size === items.length;

  function message(id,text='',error=false) {
    $(id).textContent = text;
    $(id).classList.toggle('error',error);
    $(id).hidden = !text;
  }
  function status(text,error) { message('draftStatus',text,error); }
  function label(node,symbol,text) { node.replaceChildren(icon(symbol),text); }

  function forget(id) {
    try { sessionStorage.removeItem(undoKey(id)); } catch {}
    if (job?.id === id) {
      abort();
      resetCaptions();
      undo = null;
    }
  }

  function sync(project,items) {
    if (training) return;
    const changed = project.id !== job?.id;
    job = project;
    clips = new Map(items.map(c => [c.id,c]));
    $('createDraft').hidden = false;
    if (changed) {
      abort();
      if (dialog.open) dialog.close();
      resetCaptions();
      form.reset();
      choose('draftStyle','style','balanced');
      choose('draftLength','sec','10');
      undo = null;
      try { undo = JSON.parse(sessionStorage.getItem(undoKey(job.id))); } catch {}
    }
    if (proposal && !validCuts(proposal.items)) discardProposal();
    if (!validCuts(undo)) undo = null;
    showUndo();
    if (first) {
      first=false;
      if (entry.get('draft')==='1' && (!entry.get('job') || entry.get('job')===job.id)) {
        $('draftQuery').value=(entry.get('query')||'').slice(0,120);
        open();
      }
    }
  }

  function showUndo() {
    $('draftUndoBar').hidden = $('undoDraft').hidden = !undo;
  }

  function saveUndo(items) {
    undo = items?.length ? items : null;
    try {
      if (undo) sessionStorage.setItem(undoKey(job.id),JSON.stringify(undo));
      else sessionStorage.removeItem(undoKey(job.id));
    } catch {}
    showUndo();
  }

  function replaceSelection(items) {
    selection.clear();
    for (const cut of items) selection.set(cut.id,clips.get(cut.id));
    drawSelection(items);
  }

  $('applyDraft').onclick = () => {
    stop();
    const source = job.id, proposed = proposal;
    const apply = () => {
      if (source !== job.id || proposed !== proposal || !validCuts(proposed.items)) return;
      const items = proposed.items.map(({id,inMs,outMs}) => ({id,inMs,outMs}));
      const before = promoEditor.snapshot();
      // Reopening the same proposal should not consume a useful undo point.
      if (JSON.stringify(before)!==JSON.stringify(items)) saveUndo(before);
      dialog.close();
      replaceSelection(items);
      $('composePromo').click();
    };
    if (selection.size) {
      confirmAction('Заменить текущий монтаж?',
        'В подборке уже есть сцены. Сохраним их порядок и границы до следующей замены. Чтобы отменить, нажмите «Вернуть выбор».',
        'Заменить',apply);
    } else apply();
  };

  $('undoSelection').onclick = $('undoDraft').onclick = () => {
    const source = job.id, saved = undo;
    const inEditor = $('promo').open;
    if (inEditor) promoEditor.stop();
    confirmAction('Вернуть предыдущий выбор?',
      'Восстановим порядок и границы, которые были до применения черновика. Текущие правки будут потеряны.',
      'Вернуть', () => {
        const restore = () => {
          if (source!==job.id || saved!==undo || !validCuts(saved)) return;
          replaceSelection(saved);
          saveUndo(null);
          if (inEditor) $('composePromo').click();
          else speak('Восстановлены предыдущие сцены и их границы.');
        };
        // Let the current editor release its rendered MP4 before opening the restored cut.
        if (inEditor) {
          $('promo').addEventListener('close',restore,{once:true});
          $('promo').close();
        } else restore();
      });
  };

  function choose(group,key,value) {
    for (const btn of $(group).querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset[key]===value));
    }
    if (key==='sec') {
      if (value) $('draftSeconds').value='';
      $('draftSeconds').parentElement.classList.toggle('current',!value);
    }
  }
  for (const [group,key] of [['draftStyle','style'],['draftLength','sec']]) {
    for (const btn of $(group).querySelectorAll('button')) {
      btn.onclick=()=>choose(group,key,btn.dataset[key]);
    }
  }
  $('draftSeconds').oninput = () => choose('draftLength','sec',$('draftSeconds').value ? null : '10');
  $('draftSeconds').onfocus = () => $('draftSeconds').select();

  function markTopics() {
    const query=$('draftQuery').value.trim().toLowerCase();
    for (const btn of $('draftTopics').querySelectorAll('[aria-pressed]')) {
      btn.setAttribute('aria-pressed',String(query===btn.textContent.toLowerCase()));
    }
  }
  $('draftQuery').oninput=markTopics;
  function eligible() {
    const excluded=excludedByEditor();
    return [...clips.values()].filter(c=>duration(c)>=500 && !excluded.has(c.id));
  }
  function topics(expand=false) {
    const shelf=$('draftTopics');
    shelf.replaceChildren();
    const names=[...new Set(eligible().map(title))]
      .filter(name => name && !['Тема не определена','Низкий контраст','Сцена'].includes(name));
    for (const name of names.slice(0,expand?names.length:4)) {
      const btn=el('button','',name);
      btn.type='button';
      btn.setAttribute('aria-pressed','false');
      btn.onclick=()=>{
        $('draftQuery').value=btn.getAttribute('aria-pressed')==='true'?'':name;
        markTopics();
      };
      shelf.append(btn);
    }
    if (names.length>4) {
      const more=el('button','',expand?'Свернуть':'Ещё '+(names.length-4));
      more.type='button';
      more.setAttribute('aria-expanded',String(expand));
      more.onclick=()=>{ topics(!expand); shelf.lastElementChild.focus(); };
      shelf.append(more);
    }
    markTopics();
  }

  function open() {
    const items=eligible(), excluded=excludedByEditor();
    for (const id of locked) if (excluded.has(id)) locked.delete(id);
    if (proposal?.items.some(c=>excluded.has(c.id))) discardProposal(true);
    if (proposal) locks();
    $('draftFilm').textContent=job.title+' · '+(job.duration>180
      ? time(Math.round(job.duration*1000)).split('.')[0] : sec(Math.round(job.duration*1000)));
    $('captionGuide').textContent=job.duration>180
      ? 'SRT или VTT в UTF-8, до 2 МиБ. Можно выбрать файл на весь фильм. На сервер попадут только реплики из предложенных сцен, до 500. Текст не сохраняется.'
      : 'Субтитры помогут найти фразу и сохранить реплики целиком. До 256 КиБ, UTF-8. Для подбора текст передаётся на сервер и не сохраняется.';
    $('draftStills').replaceChildren(...items.slice(0,3).map(thumbnail));
    topics();
    updatePage(!!proposal);
    showDialog('draft');
    const id=job.id;
    speech=false;
    speechButton();
    if (items.some(c=>Number.isFinite(c.features?.audioDb))) {
      request('/api/health').then(result=>{
        if (id===job.id && dialog.open) {
          speech=!!result.speech;
          speechButton();
        }
      }).catch(()=>{});
    }
  }
  $('createDraft').onclick=open;
  dialog.onclose=()=>{ if (!dialog.open) { stop(); abort(); } };

  function updatePage(review) {
    stop();
    status();
    form.hidden=review;
    $('draftResult').hidden=!review;
    $('makeDraft').hidden=review;
    $('backToDraft').hidden=review||!proposal;
    $('draftSettings').hidden=$('applyDraft').hidden=$('rerollDraft').hidden=!review;
    $('draftTitle').textContent=review?'Три сцены для промо':'Черновик с ИИ';
    $('draftRetained').textContent=locked.size
      ? 'Сохраним закреплённые сцены ('+locked.size+'). При смене задания границы могут измениться.'
      : selection.size?'Текущий монтаж останется прежним, пока вы не подтвердите замену.':'';
    const skipped=excludedByEditor().size;
    if (skipped) $('draftRetained').textContent+=' Не используем отклонённые сцены ('+skipped+').';
    const pane=review?$('draftResult'):form;
    pane.scrollTop=0;
    if (dialog.open) $('draftClose').focus({preventScroll:true});
  }
  $('backToDraft').onclick=()=>updatePage(true);
  $('draftSettings').onclick=()=>updatePage(false);

  // No transcript, search term, file name or quote is written to browser storage.
  function discardProposal(keepLocks=false) {
    stop();
    settings=proposal=null;
    if (!keepLocks) locked.clear();
    rejected=[];
    cards.replaceChildren();
    $('draftRetained').textContent=locked.size?'Оставим закреплённые сцены ('+locked.size+').':'';
    $('draftSummary').textContent='';
    $('draftWarning').textContent='';
    $('backToDraft').hidden=true;
  }
  let unsaved=false;
  function warnOnLeave(e) { e.preventDefault(); e.returnValue=true; }
  function markEdited(value) {
    unsaved=value;
    if (value) window.addEventListener('beforeunload',warnOnLeave);
    else window.removeEventListener('beforeunload',warnOnLeave);
  }
  function protect(action,label='Заменить') {
    if (!unsaved) return action();
    const current=job.id;
    confirmAction('Отказаться от правок субтитров?',
      'Исправленный текст будет потерян. Чтобы сохранить его, отмените действие и скачайте исходный SRT в настройках черновика.',
      label,()=>{ if (job.id===current) action(); });
  }
  function resetCaptions(keepLocks=false) {
    markEdited(false);
    discardProposal(keepLocks);
    $('captionEditor').hidden=true;
    $('captionEditor').open=false;
    $('captionRows').replaceChildren();
    cues=[];
    autoSpeech=false;
    $('draftCaptions').value='';
    $('captionName').textContent='';
    $('captionDetails').hidden=true;
    $('attachCaptions').textContent='Добавить SRT / VTT';
    message('captionStatus');
  }
  function setCaptions(data,name,warning,recognized=false) {
    resetCaptions(true);
    cues=data;
    autoSpeech=recognized;
    buildCaptionRows();
    $('captionEditor').hidden=false;
    $('captionName').textContent=name+' · '+cues.length+' '+plural(cues.length,['реплика','реплики','реплик']);
    $('captionDetails').hidden=false;
    $('attachCaptions').textContent='Заменить файл';
    message('captionStatus',[warning,autoSpeech?'Запас на границах реплик — 0,25 с.':''].filter(Boolean).join(' '));
  }
  function buildCaptionRows() {
    const container=$('captionRows');
    container.replaceChildren();
    cues.forEach((cue,i)=>{
      const row=el('div','caption-row');
      const name=pad(i+1)+' · '+time(cue.startMs)+' – '+time(cue.endMs);
      const label=el('label','mono',name);
      const text=el('textarea');
      text.id='cue-'+i;
      text.value=cue.text;
      text.rows=2;
      text.maxLength=300;
      text.spellcheck=false;
      text.setAttribute('autocomplete','off');
      label.htmlFor=text.id;
      const use=el('button','text','В запрос');
      use.type='button';
      use.title='Вставить слова реплики в поиск по сценам';
      use.onclick=()=>{
        $('draftQuery').value=cue.text.slice(0,120);
        markTopics();
        $('draftQuery').focus();
        $('draftQuery').select();
      };
      text.oninput=()=>{
        markEdited(true);
        cue.text=text.value.replace(/\s+/g,' ').trim();
        text.setAttribute('aria-invalid',String(!cue.text));
        use.disabled=!cue.text;
        if (proposal) discardProposal(true);
      };
      row.append(label,use,text);
      container.append(row);
    });
  }

  function validCaptions() {
    const invalid=cues.findIndex(c=>!c.text);
    if (invalid<0) return true;
    $('captionEditor').open=true;
    $('cue-'+invalid).focus();
    message('captionStatus','Введите текст реплики '+(invalid+1)+' или уберите субтитры.',true);
    return false;
  }
  $('clearCaptions').onclick=()=>protect(()=>resetCaptions(true),'Убрать');
  $('downloadCaptions').onclick=()=>{
    if (!validCaptions()) return;
    saveSrt(cues,'');
    markEdited(false);
  };
  function saveSrt(lines,suffix) {
    const srt=lines.map((c,i)=>[i+1,srtTime(c.startMs)+' --> '+srtTime(c.endMs),c.text].join('\r\n')).join('\r\n\r\n');
    const link=el('a');
    const url=URL.createObjectURL(new Blob([srt+'\r\n'],{type:'application/x-subrip;charset=utf-8'}));
    link.href=url;
    link.download='cinatra-'+job.id+suffix+'.srt';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),10000);
  }

  function speechButton() {
    $('transcribe').hidden=!speech;
    label($('transcribe'),pending?.type==='speech'?'close':'wave',pending?.type==='speech'?'Отменить':'Распознать речь');
  }
  function busy() {
    const waiting=!!pending;
    const loading=pending?.type==='draft';
    for (const id of ['makeDraft','backToDraft','draftSettings','applyDraft']) $(id).disabled=waiting;
    $('draftCaptions').disabled=$('clearCaptions').disabled=waiting;
    $('captionEditor').inert=waiting;
    $('transcribe').disabled=waiting && pending.type!=='speech';
    $('rerollDraft').disabled=waiting || locked.size===3 || !clips || eligible().length<=3;
    cards.inert=loading;
    $('draftPlayAll').disabled=waiting;
    form.inert=loading;
    dialog.setAttribute('aria-busy',String(waiting));
    speechButton();
  }
  function abort() {
    ++version;
    pending?.controller.abort();
    pending=null;
    message('captionStatus');
    busy();
  }
  function start(type) {
    const controller=new AbortController();
    pending={type,controller};
    busy();
    return {controller,token:++version};
  }
  function done(token) {
    if (token!==version) return;
    pending=null;
    busy();
  }
  $('draftCaptions').onchange=async()=>{
    const file=$('draftCaptions').files[0];
    $('draftCaptions').value='';
    if (!file || pending) return;
    protect(()=>readFile(file));
  };
  async function readFile(file) {
    const {token}=start('file');
    try {
      if (!/\.(srt|vtt)$/i.test(file.name)) throw new Error('Выберите файл SRT или VTT.');
      if (file.size>(job.duration>180 ? 2*1024**2 : 256*1024))
        throw new Error('Файл превышает '+(job.duration>180 ? '2 МиБ.' : '256 КиБ.'));
      const text=await file.text();
      if (version!==token) return;
      if (!window.parseCaptions) throw new Error('Чтение субтитров недоступно. Обновите страницу.');
      setCaptions(window.parseCaptions(text,Math.round(job.duration*1000),[...clips.values()]),file.name);
    } catch (e) {
      if (version===token) message('captionStatus',e.message,true);
    } finally { done(token); }
  }

  $('transcribe').onclick=()=>{
    if (pending?.type==='speech') {
      abort();
      return message('captionStatus','Распознавание отменено.');
    }
    if (pending) return;
    protect(recognize);
  };
  async function recognize() {
    const {controller,token}=start('speech');
    const timeout=setTimeout(()=>controller.abort(),150000);
    message('captionStatus','Распознаём русскую речь. Это может занять пару минут…');
    try {
      const response=await fetch(pathFor(job.id)+'/transcribe',{method:'POST',signal:controller.signal});
      const data=await response.json();
      if (version!==token) return;
      if (!response.ok) throw new Error(data.error||'Распознавание временно недоступно.');
      if (!data.cues?.length) return message('captionStatus',data.warning||'Речь не найдена. Можно добавить субтитры из файла.');
      setCaptions(data.cues,'Распознано',data.warning||'Проверьте распознанные реплики перед монтажом.',true);
    } catch (e) {
      if (version===token) message('captionStatus',controller.signal.aborted
        ? 'Распознавание заняло больше 150 секунд. Попробуйте ещё раз или загрузите SRT.'
        : 'Не удалось распознать речь. '+(e instanceof TypeError?'Проверьте соединение.':e.message),true);
    } finally {
      clearTimeout(timeout);
      done(token);
    }
  };

  form.onsubmit = e => {
    e.preventDefault();
    if (pending || !validCaptions()) return;
    const chosen=$('draftLength').querySelector('[aria-pressed=true]')?.dataset.sec;
    const input=chosen||$('draftSeconds').value.trim().replace(',','.');
    const targetMs=Math.round(Number(input)*1000);
    if (!/^\d+(\.\d{1,3})?$/.test(input) || targetMs<3000 || targetMs>60000) {
      $('draftSeconds').focus();
      return status('Введите от 3 до 60 секунд. Можно указать до трёх знаков после запятой.',true);
    }
    const style=$('draftStyle').querySelector('[aria-pressed=true]').dataset.style;
    generate({targetMs,style,query:$('draftQuery').value.trim()});
  };
  $('rerollDraft').onclick=()=>generate(settings,'all');

  async function generate(brief,replace) {
    if (pending) return;
    stop();
    const previous=proposal?.items.map(c=>c.id)||[];
    const keep=replace && replace!=='all' ? previous.filter(id=>id!==replace) : [...locked];
    const dropped=previous.filter(id=>!keep.includes(id));
    const strict=[...excludedByEditor()].filter(id=>clips.has(id) && duration(clips.get(id))>=500);
    const capacity=eligible().length-3;
    if (capacity<0) return status(strict.length
      ? 'Недостаточно сцен. Верните часть отклонённых сцен, чтобы осталось хотя бы три.'
      : 'Для черновика нужны три сцены длиной от 0,5 с.',true);
    const recent=replace
      ? [...new Set([...dropped,...rejected])].filter(id=>!keep.includes(id) && !strict.includes(id)).slice(0,capacity)
      : [];
    const excluded=[...strict,...recent];
    const {controller,token}=start('draft');
    const timeout=setTimeout(()=>controller.abort(),30000);
    status('Выбираем сцены и проверяем границы…');
    try {
      const body={...brief,locked:keep,excluded,cues,autoSpeech};
      const data=await request(pathFor(job.id)+'/draft',{
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify(body),signal:controller.signal
      });
      if (token!==version || !dialog.open) return;
      if (data.engine!=='cinatra-core/draft-v1' || !validCuts(data.items) || data.items.length!==3
        || data.targetMs!==brief.targetMs || !keep.every(id=>data.items.some(c=>c.id===id))
        || data.items.some(c=>excluded.includes(c.id))
        || data.items.reduce((sum,c)=>sum+c.outMs-c.inMs,0)!==data.durationMs) {
        throw new Error('Получены несовместимые сцены. Повторите подбор.');
      }
      const oldTop=$('draftResult').scrollTop;
      settings=brief;
      proposal=data;
      rejected=recent;
      drawProposal();
      updatePage(true);
      if (replace) {
        $('draftResult').scrollTop=oldTop;
        if (replace!=='all') {
          const row=[...cards.children].find(node=>!previous.includes(node.dataset.id));
          if (row) {
            row.querySelector('.draft-replace').focus({preventScroll:true});
            row.scrollIntoView({block:'nearest'});
            status('Новая сцена — '+clips.get(row.dataset.id).title+'. Границы пересчитаны.');
          }
        } else status('Вариант обновлён. Проверьте порядок и длительность сцен.');
      }
    } catch (e) {
      if (token===version) status(e.message,true);
    } finally {
      clearTimeout(timeout);
      done(token);
    }
  }

  function drawProposal() {
    const {items,query,durationMs,targetMs,warning}=proposal;
    $('draftTotal').textContent='Промо · '+sec(durationMs);
    $('draftSummary').textContent=[styles[settings.style],'цель '+sec(targetMs),query?'«'+query+'»':''].filter(Boolean).join(' · ');
    message('draftWarning',warning);
    cards.replaceChildren();
    items.forEach((item,i)=>{
      const clip=clips.get(item.id);
      const start=Math.round(clip.start*1000);
      const row=el('article');
      row.dataset.id=item.id;
      const play=el('button','draft-play');
      const video=el('video');
      video.playsInline=true;
      video.preload='none';
      video.poster=clip.poster;
      const count=el('span','draft-position mono',pad(i+1));
      const run=el('span','draft-run mono',sec(item.outMs-item.inMs));
      play.append(video,icon('play'),count,run,el('i'));
      play.setAttribute('aria-label','Смотреть сцену '+clip.title);
      play.setAttribute('aria-pressed','false');
      play.onclick=()=>active?.button===play ? stop() : playItem(i,false);
      const desc=el('div','draft-description');
      desc.append(el('h4','',title(clip)),
        el('span','mono',time(start+item.inMs)+' – '+time(start+item.outMs)),
        el('p','',item.reason));
      if (item.excerpt) desc.append(el('p','draft-excerpt','«'+item.excerpt+'»'));
      else if (item.match) desc.append(el('p','draft-excerpt','По теме · '+item.match));
      if (item.speechCut) desc.append(el('p','draft-risk','Граница внутри реплики. Проверьте фразу на слух.'));
      const actions=el('div','draft-card-actions');
      const pin=el('button','button draft-lock');
      const replace=el('button','button draft-replace');
      label(replace,'refresh','Заменить');
      replace.setAttribute('aria-label','Заменить сцену '+clip.title);
      pin.onclick=()=>{
        locked.has(item.id)?locked.delete(item.id):locked.add(item.id);
        status();
        locks();
      };
      replace.onclick=()=>generate(settings,item.id);
      actions.append(pin,replace);
      row.append(play,desc,actions);
      cards.append(row);
    });
    locks();
  }

  function locks() {
    const limited=eligible().length<=3, fixed=locked.size===3 || limited;
    $('rerollDraft').disabled=fixed;
    $('draftHelp').textContent=limited?'Доступны только три сцены. В настройках можно изменить темп или длину.'
      : fixed?'Все три сцены закреплены. Снимите закрепление, чтобы получить другой вариант.'
      : 'Закрепите сцены, которые хотите оставить. При замене ИИ может изменить их границы, чтобы уложиться в заданное время.';
    for (const row of cards.children) {
      const id=row.dataset.id;
      const pin=row.querySelector('.draft-lock'), pinned=locked.has(id);
      pin.setAttribute('aria-pressed',String(pinned));
      pin.setAttribute('aria-label',(pinned?'Открепить':'Закрепить')+' сцену '+clips.get(id).title);
      label(pin,pinned?'check':'pin',pinned?'Закреплено':'Закрепить');
      row.querySelector('.draft-replace').disabled=pinned || limited;
    }
  }

  // Preview the proposed cut only. The main player records views, this one does not.
  function stop() {
    if (!active) return;
    const {button,video,frame}=active;
    active=null;
    cancelAnimationFrame(frame);
    video.pause();
    video.removeAttribute('src');
    video.load();
    button.setAttribute('aria-pressed','false');
    button.querySelector('svg').replaceWith(icon('play'));
    button.querySelector('i').style.width='0';
    label($('draftPlayAll'),'play','Смотреть всё');
  }

  function playItem(i,all) {
    stop();
    status();
    const item=proposal.items[i], row=cards.children[i], clip=clips.get(item.id);
    const button=row.querySelector('.draft-play'), video=button.querySelector('video');
    const bar=button.querySelector('i');
    const now=active={button,video,all};
    const tick=()=>{
      if (active!==now) return;
      const ms=Math.round(video.currentTime*1000);
      if (video.ended || ms>=item.outMs) {
        stop();
        if (all && proposal.items[i+1]) playItem(i+1,true);
        return;
      }
      bar.style.width=100*Math.max(0,ms-item.inMs)/(item.outMs-item.inMs)+'%';
      now.frame=requestAnimationFrame(tick);
    };
    button.setAttribute('aria-pressed','true');
    button.querySelector('svg').replaceWith(icon('pause'));
    if (all) {
      label($('draftPlayAll'),'pause','Остановить');
      button.scrollIntoView({block:'nearest'});
    }
    video.src=clip.src;
    video.currentTime=item.inMs/1000;
    video.play().then(tick).catch(()=>{
      if (active!==now) return;
      stop();
      status('Не удалось показать сцену. Проверьте соединение и доступ к видео.',true);
    });
  }
  $('draftPlayAll').onclick=()=>active?.all?stop():playItem(0,true);
  document.addEventListener('visibilitychange',()=>{if (document.hidden) stop();});
  return {sync,forget,saveSrt,protect,captions:()=>cues.every(c=>c.text)?cues:[]};
}
