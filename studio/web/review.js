'use strict';

// These are editorial decisions for one cut. They are never sent to the
// viewer history endpoint. The draft receives only ineligible clip IDs.
function createReview({$,el,thumbnail,range,points,selection,showDialog,goTo,ordered}) {
  const reasons=new Map([
    ['context','Нужен контекст'],['spoiler','Спойлер'],['speech','Обрыв фразы'],
    ['quality','Слабый кадр'],['duplicate','Похожа на другую'],['topic','Не по теме'],['other','Другое']
  ]);
  const sheet=$('reviewSheet'), reject=$('decline'), notice=$('reviewNotice');
  const key=id=>'review/'+id;
  let job, clip, clips=[], active=false, none=false, declined=new Map();
  function save() {
    try {
      if (!none && !declined.size) sessionStorage.removeItem(key(job.id));
      else sessionStorage.setItem(key(job.id),JSON.stringify({none,reasons:[...declined]}));
    } catch {}
  }
  function forget(id) {
    try { sessionStorage.removeItem(key(id)); } catch {}
  }
  function sync(project,items,editor) {
    if (reject.open) reject.close();
    if (sheet.open) sheet.close();
    if (project.id!==job?.id) {
      declined=new Map();
      none=false;
      try {
        const stored=JSON.parse(sessionStorage.getItem(key(project.id)));
        const valid=new Set(items.map(c=>c.id));
        if (Array.isArray(stored?.reasons)) {
          for (const item of stored.reasons) {
            if (Array.isArray(item) && valid.has(item[0]) && reasons.has(item[1])) declined.set(item[0],item[1]);
          }
        }
        none=stored?.none===true;
      } catch {}
    }
    job=project;
    clips=items;
    active=editor;
    $('reviewTools').hidden=!active;
    notice.hidden=true;
    $('contextOpen').querySelector('span').textContent=job.demo?'Рядом':'В исходнике';
    $('contextOpen').title=job.demo?'Посмотреть соседние сцены':'Проверить границы в исходном файле';
  }
  const decided=c=>selection.has(c.id)||declined.has(c.id);
  function top() {
    const first=clips.slice(0,10);
    return {total:first.length,done:first.filter(decided).length,kept:first.filter(c=>selection.has(c.id)).length};
  }
  function paint(current) {
    if (!job) return;
    clip=current;
    let changed=false;
    // An explicit selection, including an accepted edit or undo, wins.
    if (selection.size && none) { none=false; changed=true; }
    for (const id of selection.keys()) if (declined.delete(id)) changed=true;
    if (changed) save();
    if (!active || !clip) return;
    const chosen=selection.has(clip.id), reason=reasons.get(declined.get(clip.id));
    $('reject').disabled=chosen;
    $('reject').title=chosen?'Сначала уберите сцену из подборки':'Отметить причину';
    $('reject').querySelector('span').textContent=reason?'Причина':'Не подходит';
    notice.hidden=!reason;
    notice.querySelector('span').textContent=reason?'Пропускаем · '+reason:'';
    const count=declined.size+selection.size;
    $('reviewOpen').querySelector('span').textContent='Решения '+count+'/'+clips.length;
    $('reviewOpen').title='Решения по всем сценам в порядке оценки ИИ';
    $('reviewAdvance').disabled=!nextInOrder();
    for (const row of $('list').children) {
      const text=reasons.get(declined.get(row.dataset.id));
      const preview=row.querySelector('.preview'), tag=row.querySelector('.skip-reason');
      row.classList.toggle('skipped',!!text);
      if (text) {
        if (tag) tag.textContent=text;
        else row.querySelector('.copy').append(el('small','skip-reason',text));
        preview.setAttribute('aria-description','Пропускаем · '+text);
      } else {
        tag?.remove();
        preview.removeAttribute('aria-description');
      }
    }
    for (const tick of $('timeline').children) tick.classList.toggle('skipped',declined.has(tick.dataset.id));
  }
  $('reject').onclick=()=>{
    if (!active || selection.has(clip.id)) return;
    $('declineScene').textContent=clip.title+' · '+range(clip);
    $('declineShared').hidden=!job.publication?.clipIds?.includes(clip.id);
    $('declineReasons').replaceChildren();
    for (const [code,label] of reasons) {
      const button=el('button','button',label);
      button.dataset.reason=code;
      button.setAttribute('aria-pressed',String(declined.get(clip.id)===code));
      button.onclick=()=>{
        declined.set(clip.id,code);
        save();
        paint(clip);
        reject.close();
        $('restoreDecision').focus({preventScroll:true});
      };
      $('declineReasons').append(button);
    }
    showDialog('decline');
  };
  $('restoreDecision').onclick=()=>{
    declined.delete(clip.id);
    save();
    paint(clip);
    $('reject').focus({preventScroll:true});
  };
  function nextInOrder() {
    const all=ordered(), start=all.findIndex(c=>c.id===clip.id);
    for (let i=1; i<all.length; i++) {
      const item=all[(start+i)%all.length];
      if (!decided(item)) return item;
    }
  }
  $('reviewAdvance').onclick=()=>{
    const item=nextInOrder();
    if (item) goTo(item.id);
  };
  function jump(item) {
    if (!item) return;
    sheet.close();
    goTo(item.id);
  }
  function outcome() {
    const button=$('reviewNone');
    button.disabled=selection.size>0;
    button.title=button.disabled?'Сначала очистите подборку':'Итог для всего видео';
    button.setAttribute('aria-pressed',String(none));
    button.textContent=none?'Снять отметку':'Ничего не подошло';
    $('reviewOutcome').hidden=!none;
    $('reviewOutcome').textContent=none?'Итог по видео · ничего не подошло. Сцены без решения остаются без оценки.':'';
  }
  function open() {
    if (!active) return;
    const {total,done,kept}=top();
    $('reviewFilm').textContent=job.title;
    $('reviewCounts').textContent='Выбрано '+selection.size+' · Пропущено '+declined.size+
      ' · Без решения '+(clips.length-selection.size-declined.size);
    $('reviewTop').textContent='Первые '+total+' по оценке ИИ · решений '+done+' из '+total+' · в подборке '+kept;
    const list=$('reviewList');
    list.replaceChildren();
    clips.forEach((item,index)=>{
      const chosen=selection.has(item.id), reason=reasons.get(declined.get(item.id));
      const row=el('button','decision');
      row.dataset.id=item.id;
      row.dataset.status=chosen?'selected':reason?'declined':'pending';
      const desc=el('span','decision-info');
      desc.append(el('b','',item.title),el('small','mono',range(item)+' · '+points(item.score)+'/100'));
      row.append(el('small','mono',String(index+1)),thumbnail(item),desc,
        el('span','decision-label',chosen?'В подборке':reason||'Без решения'));
      row.onclick=()=>jump(item);
      list.append(row);
    });
    const next=clips.find(c=>!decided(c));
    $('reviewNext').disabled=!next;
    $('reviewNext').textContent=next?'К следующей':'Всё разобрано';
    $('reviewNext').onclick=()=>jump(next);
    outcome();
    showDialog('reviewSheet');
    list.scrollTop=sheet.scrollTop=0;
  }
  $('reviewOpen').onclick=open;
  $('reviewNone').onclick=()=>{
    if (selection.size) return;
    none=!none;
    save();
    outcome();
  };
  $('reviewCsv').onclick=()=>{
    // No prompts, user-provided titles, file names or free text in the file.
    const rows=['clip_id,ai_rank,start_sec,end_sec,score_100,decision,reason_code,outcome'];
    clips.forEach((c,index)=>{
      const reason=declined.get(c.id);
      rows.push([c.id.replace(/[^a-z0-9_-]/gi,'').replace(/^-+/,''),index+1,c.start.toFixed(3),c.end.toFixed(3),
        points(c.score),selection.has(c.id)?'selected':reason?'declined':'pending',reason||'',
        none?'none_usable':selection.size?'selection':'undecided'].join(','));
    });
    const url=URL.createObjectURL(new Blob(['\ufeff'+rows.join('\r\n')],{type:'text/csv;charset=utf-8'}));
    const link=el('a');
    link.href=url;
    link.download='cinatra-'+job.id+'-review.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),10000);
  };
  return {sync,paint,forget,excluded:()=>new Set(declined.keys())};
}
