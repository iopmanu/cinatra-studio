'use strict';

// Keep a single edit list for preview, ordered CSV and the server request.
// Internally all cuts are integer milliseconds relative to the individual clip.
function createPromoEditor({$, el, thumbnail, icon, byTime, pathFor, downloadCsv, confirmAction, showDialog, training, captions, saveSrt}) {
  const dialog = $('promo'), player = $('promoVideo'), result = $('resultVideo');
  const list = $('cutList'), minMs = 500;
  const duration = clip => Math.round((clip.end - clip.start) * 1000);
  const sourceStart = cut => Math.round(cut.clip.start * 1000);
  const origin = clip => ({clip, inMs: 0, outMs: duration(clip)});
  const length = cut => cut.outMs - cut.inMs;
  const trimmed = cut => cut.inMs !== 0 || cut.outMs !== duration(cut.clip);
  const seconds = ms => (ms / 1000).toFixed(3);
  const pad = n => String(n).padStart(2,'0');
  const clock = ms => pad(Math.floor(ms / 60000)) + ':' + pad(Math.floor(ms / 1000) % 60)
    + '.' + String(Math.floor(ms % 1000)).padStart(3,'0');
  const payload = () => cuts.map(({clip,inMs,outMs}) => ({id:clip.id,inMs,outMs}));
  const total = () => cuts.reduce((sum,c) => sum + length(c), 0);
  const storageKey = id => 'promo/' + id;
  let job, clips = [], cuts = [], index = 0, frame, playing, paused;
  let rendering, readyUrl;

  function forget(id) {
    try {
      sessionStorage.removeItem('selection/'+id);
      sessionStorage.removeItem(storageKey(id));
    } catch {}
  }

  function sync(project, selection, replacement) {
    $('composePromo').hidden = training;
    if (training || !project) return;
    if (dialog.open) dialog.close();
    const previous = job?.id === project.id ? payload() : null;
    job = project;
    clips = [...selection.values()].sort(byTime);
    const remaining = new Map(clips.map(c => [c.id,c]));
    let saved = replacement ?? previous;
    if (!saved) {
      try { saved = JSON.parse(sessionStorage.getItem(storageKey(job.id))); } catch {}
    }
    cuts = [];
    if (Array.isArray(saved)) {
      for (const item of saved) {
        const clip = remaining.get(item?.id);
        if (!clip || !Number.isInteger(item.inMs) || !Number.isInteger(item.outMs)
          || item.inMs < 0 || item.outMs > duration(clip) || length(item) < minMs) continue;
        remaining.delete(clip.id);
        cuts.push({clip, inMs:item.inMs, outMs:item.outMs});
      }
    }
    // Keep explicit sequencing. With only trims, new selections follow source order.
    const reordered = cuts.some((c,i) => i && byTime(cuts[i-1].clip,c.clip) > 0);
    for (const clip of remaining.values()) cuts.push(origin(clip));
    if (!reordered) cuts.sort((a,b) => byTime(a.clip,b.clip));
    $('composePromo').disabled = !cuts.length;
    persist();
  }

  function persist() {
    const edited = cuts.some((cut,i) => trimmed(cut) || cut.clip.id !== clips[i].id);
    $('resetPromo').disabled = !edited;
    $('tray').classList.toggle('edited', edited);
    if (edited) $('hint').textContent = 'В промо есть правки';
    else if (cuts.length) $('hint').textContent = 'Таймкоды для монтажа';
    try {
      if (edited) sessionStorage.setItem(storageKey(job.id), JSON.stringify(payload()));
      else sessionStorage.removeItem(storageKey(job.id));
      $('draftInfo').textContent = 'Черновик сохранён в этой вкладке. Чтобы добавить или убрать сцену, вернитесь к отбору.';
    } catch {
      $('draftInfo').textContent = 'Браузер запретил хранение черновика. Скачайте CSV до обновления страницы.';
    }
  }

  function status(text, error = false) {
    $('promoStatus').textContent = text;
    $('promoStatus').classList.toggle('error', error);
  }

  function button(id, symbol, label) {
    $(id).replaceChildren(icon(symbol), el('span','',label));
  }

  function cutName(cut) { return cut.clip.title.replace(/^\d+\s*·\s*/, ''); }
  function drawList() {
    list.replaceChildren();
    $('cutCount').textContent = cuts.length;
    cuts.forEach((cut,i) => {
      const row = el('li');
      const select = el('button','cut-select');
      const copy = el('span','copy');
      copy.append(el('b','',cutName(cut)), el('small','mono'));
      select.append(el('span','mono cut-number',pad(i+1)), thumbnail(cut.clip), copy);
      select.onclick = () => {
        selectCut(i);
        if (matchMedia('(max-width:840px)').matches) player.scrollIntoView({block:'start'});
      };
      row.append(select);
      for (const step of [-1,1]) {
        const up = step === -1;
        const move = el('button',up?'cut-up':'cut-down');
        move.title = 'Переместить ' + (up?'выше':'ниже') + ' · ' + cut.clip.title;
        move.setAttribute('aria-label',move.title);
        move.disabled = !cuts[i+step];
        move.append(icon('down'));
        move.onclick = () => {
          const to = i+step;
          [cuts[i],cuts[to]] = [cuts[to],cuts[i]];
          invalidate();
          drawList();
          selectCut(to);
          const item = list.children[to];
          const target = item.querySelector(up?'.cut-up':'.cut-down');
          (target.disabled ? item.firstElementChild : target).focus({preventScroll:true});
          status('Сцена «' + cutName(cut) + '» на позиции ' + (to+1) + '.');
        };
        row.append(move);
      }
      list.append(row);
      updateRow(i);
    });
  }

  function updateRow(i) {
    const cut = cuts[i], row = list.children[i];
    const start = sourceStart(cut);
    const text = clock(start+cut.inMs) + ' – ' + clock(start+cut.outMs);
    row.dataset.id = cut.clip.id;
    row.querySelector('small').textContent = 'Сцена ' + cut.clip.id.slice(1) + ' · '
      + (length(cut)/1000).toLocaleString('ru-RU',{maximumFractionDigits:3}) + ' с';
    row.firstElementChild.title = cut.clip.title + ' · ' + text;
    row.classList.toggle('shortened',trimmed(cut));
  }

  function drawBounds() {
    const cut = cuts[index], full = duration(cut.clip);
    $('cutTitle').textContent = cut.clip.title;
    $('promoDuration').textContent = clock(total());
    $('resetCut').disabled = !trimmed(cut);
    for (const [handle,field,key] of [['startHandle','cutIn','inMs'],['endHandle','cutOut','outMs']]) {
      const value = sourceStart(cut)+cut[key];
      $(handle).max = full;
      $(handle).value = cut[key];
      $(handle).setAttribute('aria-valuetext',clock(value));
      $(field).value = seconds(value);
    }
    $('trimBar').style.setProperty('--left', (100*cut.inMs/full)+'%');
    $('trimBar').style.setProperty('--right', (100*(1-cut.outMs/full))+'%');
    $('cutWarning').hidden = true;
    updateRow(index);
  }

  function displayTime(ms) {
    const cut = cuts[index];
    const clamped = Math.max(cut.inMs,Math.min(cut.outMs,ms));
    const before = cuts.slice(0,index).reduce((sum,c) => sum+length(c),0);
    $('promoTime').textContent = clock(before+clamped-cut.inMs);
    $('cutCursor').style.left = (100*clamped/duration(cut.clip))+'%';
  }

  function selectCut(i, advance = false) {
    if (!advance) stop();
    index = i;
    const cut = cuts[i];
    Array.from(list.children).forEach((r,j) => r.firstElementChild.setAttribute('aria-current', String(j===i)));
    // Keep the current row visible without scrolling the player off a narrow screen.
    const row = list.children[i], rect = row.getBoundingClientRect(), box = list.getBoundingClientRect();
    if (rect.bottom > box.bottom) list.scrollTop += rect.bottom - box.bottom;
    else if (rect.top < box.top) list.scrollTop -= box.top - rect.top;
    drawBounds();
    $('promoVideoError').hidden = true;
    if (player.getAttribute('src') !== cut.clip.src || player.error) player.src = cut.clip.src;
    player.currentTime = cut.inMs / 1000;
    displayTime(cut.inMs);
  }

  function stop(canResume = false) {
    cancelAnimationFrame(frame);
    paused = canResume ? playing : null;
    playing = null;
    player.pause();
    button('playPromo','play',paused==='all'?'Продолжить':'Смотреть всё');
    button('playCut','play',paused==='one'?'Продолжить':'Только сцена');
    $('playCut').classList.remove('playing');
  }

  function playbackTick() {
    if (!playing) return;
    const position = Math.round(player.currentTime*1000);
    displayTime(position);
    if (player.ended || position >= cuts[index].outMs) {
      player.pause();
      if (playing==='all' && cuts[index+1]) {
        selectCut(index+1,true);
        play();
      } else {
        stop();
        player.currentTime = (cuts[index].outMs-40)/1000;
        displayTime(cuts[index].outMs);
      }
    } else frame = requestAnimationFrame(playbackTick);
  }

  function play() {
    const active = playing === 'all' ? 'playPromo' : 'playCut';
    button(active,'pause','Пауза');
    $('playCut').classList.toggle('playing',active==='playCut');
    const item = cuts[index];
    player.play().catch(error => {
      if (error.name === 'AbortError' || !dialog.open || item!==cuts[index]) return;
      stop();
      status('Воспроизведение прервалось. Повторите попытку.',true);
    });
    frame = requestAnimationFrame(playbackTick);
  }

  function togglePlayback(kind) {
    if (playing === kind) return stop(true);
    const resume = paused === kind;
    stop();
    if (!resume) selectCut(kind === 'all' ? 0 : index);
    playing = kind;
    play();
  }

  $('playPromo').onclick = () => togglePlayback('all');
  $('playCut').onclick = () => togglePlayback('one');
  $('mutePromo').onclick = () => {
    player.muted = !player.muted;
    const btn = $('mutePromo');
    btn.replaceChildren(icon(player.muted?'muted':'sound'));
    btn.title = player.muted ? 'Включить звук' : 'Выключить звук';
    btn.setAttribute('aria-label',btn.title);
  };
  player.onerror = () => {
    if (dialog.open && player.error && player.hasAttribute('src')) {
      stop();
      $('promoVideoError').hidden = false;
    }
  };
  $('retryCut').onclick = () => selectCut(index);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && playing) stop(true);
  });

  function trim(key,requested) {
    const cut = cuts[index], old = cut[key];
    const min = key==='inMs'?0:cut.inMs+minMs;
    const max = key==='inMs'?cut.outMs-minMs:duration(cut.clip);
    const value = Number.isFinite(requested) ? Math.max(min,Math.min(max,requested)) : old;
    if (value !== old) {
      stop();
      cut[key] = value;
      invalidate();
      const at = key==='inMs'?value:value-40;
      player.currentTime = at/1000;
      displayTime(at);
    }
    drawBounds();
    if (requested !== value) {
      $('cutWarning').textContent = 'Допустимо от '+seconds(sourceStart(cut)+min)+' до '
        +seconds(sourceStart(cut)+max)+' с. Сохранено '+seconds(sourceStart(cut)+value)+' с.';
      $('cutWarning').hidden = false;
    }
  }

  for (const [handle,field,key] of [['startHandle','cutIn','inMs'],['endHandle','cutOut','outMs']]) {
    const slider = $(handle), input = $(field);
    slider.oninput = () => trim(key,Number(slider.value));
    input.onchange = () => {
      const text = input.value.trim().replace(',','.');
      const ms = /^\d+(\.\d{1,3})?$/.test(text) ? Math.round(Number(text)*1000) : NaN;
      trim(key,ms-sourceStart(cuts[index]));
    };
    input.onfocus = () => {
      if (playing) stop(true);
      input.select();
    };
    input.onkeydown = slider.onkeydown = e => {
      if (e.key === 'Enter' && e.target === input) input.blur();
      const direction = {ArrowRight:1,ArrowUp:1,ArrowLeft:-1,ArrowDown:-1}[e.key];
      if (!direction || (e.target===input && ['ArrowLeft','ArrowRight'].includes(e.key))) return;
      e.preventDefault();
      trim(key,cuts[index][key] + direction*(e.shiftKey?1:100));
    };
  }

  $('trimBar').onpointerdown = e => {
    if (e.target !== $('trimBar')) return;
    const cut = cuts[index], box = $('trimBar').getBoundingClientRect();
    const ms = Math.round(duration(cut.clip)*(e.clientX-box.left-9)/(box.width-18));
    trim(ms < (cut.inMs+cut.outMs)/2 ? 'inMs' : 'outMs',ms);
  };
  $('resetCut').onclick = () => {
    cuts[index] = origin(cuts[index].clip);
    invalidate();
    selectCut(index);
  };
  $('resetPromo').onclick = () => {
    stop();
    confirmAction('Сбросить правки?', 'Вернём исходные границы и порядок по времени. Все выбранные сцены останутся в подборке.', 'Сбросить', () => {
      cuts = clips.map(origin);
      invalidate();
      drawList();
      selectCut(0);
    });
  };
  $('promoSrt').onclick = () => {
    const intervals=cuts.map(cut=>({startMs:sourceStart(cut)+cut.inMs,endMs:sourceStart(cut)+cut.outMs}));
    const timed=window.retimeCaptions(captions(),intervals);
    if (!timed.cues.length) return status('После подрезки в этих сценах нет реплик. Измените границы.');
    saveSrt(timed.cues,'-promo');
    status(timed.partialCount
      ? 'SRT сохранён. Неполных реплик — '+timed.partialCount+'. Проверьте их текст и границы.'
      : 'Время субтитров пересчитано от начала промо.',timed.partialCount>0);
  };
  $('promoCsv').onclick = () => {
    downloadCsv(cuts.map(cut => ({
      ...cut.clip,
      start:(sourceStart(cut)+cut.inMs)/1000,
      end:(sourceStart(cut)+cut.outMs)/1000
    })), '-promo');
    status('В CSV сохранён монтажный порядок. Таймкоды отсчитаны от начала видео.');
  };

  function invalidate() {
    persist();
    status('');
    releaseResult();
  }
  function releaseResult() {
    if (!readyUrl) return;
    result.pause();
    result.removeAttribute('src');
    result.load();
    $('getPromo').removeAttribute('href');
    URL.revokeObjectURL(readyUrl);
    readyUrl = null;
    button('promoDownload','download','Собрать MP4');
  }

  function busy(active) {
    dialog.querySelector('.cut-layout').inert = active;
    $('promoCsv').disabled = active;
    $('promoDownload').setAttribute('aria-busy',String(active));
    if (active) {
      $('promoDownload').replaceChildren(el('span','spin'),el('span','','Отменить'));
      status('Собираем промо… Оставьте окно открытым.');
    } else button('promoDownload',readyUrl?'play':'download',readyUrl?'Открыть MP4':'Собрать MP4');
  }
  function cancel() {
    rendering?.abort();
    rendering = null;
    busy(false);
  }
  $('promoDownload').onclick = async () => {
    if (rendering) {
      cancel();
      return status('Сборка отменена. Правки сохранены.');
    }
    stop();
    if (readyUrl) return $('promoReady').showModal();
    const controller = new AbortController();
    rendering = controller;
    busy(true);
    const timeout = setTimeout(() => controller.abort(),180000);
    try {
      const response = await fetch(pathFor(job.id)+'/promo', {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({cuts:payload()}), signal:controller.signal
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        if (rendering===controller) status(error.error || 'Не удалось собрать промо. Повторите попытку.',true);
        return;
      }
      const blob = await response.blob();
      if (rendering!==controller || !dialog.open) return;
      if (!blob.type.startsWith('video/mp4') || !blob.size) return status('Сервер не вернул видео. Повторите попытку.',true);
      readyUrl = URL.createObjectURL(blob);
      result.src = readyUrl;
      $('getPromo').href = readyUrl;
      $('getPromo').download = 'cinatra-'+job.id+'-promo.mp4';
      $('resultInfo').textContent = job.title+' · MP4 · '+(blob.size/1048576).toFixed(2)+' МБ';
      $('resultCredit').hidden = !job.credit;
      $('resultCredit').href = job.url || '#';
      $('resultCredit').textContent = job.credit || '';
      status('Промо готово. Откройте MP4 для просмотра и скачивания.');
      $('promoReady').showModal();
    } catch {
      if (rendering===controller) status('Сборка прервалась. Проверьте подключение и повторите попытку.',true);
    } finally {
      clearTimeout(timeout);
      if (rendering===controller) {
        rendering = null;
        busy(false);
      }
    }
  };

  $('promoReady').onclose = () => result.pause();
  dialog.onclose = () => {
    if (dialog.open) return;
    stop();
    cancel();
    releaseResult();
    player.removeAttribute('src');
    player.load();
  };
  $('composePromo').onclick = () => {
    if (training || !cuts.length) return;
    $('promoSrt').hidden = !captions().length;
    $('promoFilm').textContent = job.title;
    status('');
    drawList();
    showDialog('promo');
    dialog.scrollTop = 0;
    selectCut(0);
  };
  return {sync, forget, stop, snapshot:payload};
}
