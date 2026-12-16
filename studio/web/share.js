'use strict';

// A publication is a fixed set of complete clips. The selection and promo cuts
// remain editable independently in this tab.
function createPublisher({$, el, thumbnail, icon, pathFor, request, post, showDialog, speak,
  training, selection, byTime, range}) {
  const panel = $('sharePanel'), dialog = $('shareDialog'), player = $('shareVideo');
  const labels = {private:'Только вам', pending:'Ожидает публикации', live:'В общей ленте'};
  const label = item => labels[item.publication?.state] ? labels[item.publication.state]+' · ' : '';
  const expires = ms => new Date(ms).toLocaleString('ru-RU', {
    day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'
  });
  const numberOfScenes = n => n+' '+({one:'сцена',few:'сцены'}[new Intl.PluralRules('ru').select(n)] || 'сцен');
  let job, clips, state, picked = [], busy = false, version = 0, deadline, timer, expiryTimer;
  const seconds = () => Math.max(0, Math.ceil((deadline - performance.now())/1000));
  const active = () => !!state && state.state !== 'private';
  const delay = () => Math.ceil(state.delayMs/1000);
  function error(id, message = '') {
    $(id).textContent = message;
    $(id).hidden = !message;
  }
  function refreshSelection() {
    const count = selection.size;
    const shortcut = $('shareShortcut');
    shortcut.hidden = !state || !count || count > 12 || active();
    $('hint').hidden = !shortcut.hidden;
    if (!state || active()) return;
    shortcut.textContent = 'В общую ленту ↗';
    const valid = count > 0 && count <= 12;
    const button = $('shareOpen');
    button.setAttribute('aria-haspopup',valid ? 'dialog' : 'false');
    button.replaceChildren(icon(valid ? 'globe' : 'film'),
      valid ? 'В общую ленту · '+count : count ? 'Сократить подборку' : 'Выбрать сцены');
    $('shareInfo').textContent = count > 12 ? 'Для публикации оставьте в подборке от 1 до 12 сцен.'
      : valid ? 'Перед публикацией проверьте выбранные сцены и укажите название для зрителей.'
      : 'Чтобы показать фрагменты в общей ленте, выберите от 1 до 12 сцен кнопкой «+».';
  }
  function draw() {
    const status = state.state;
    panel.dataset.state = status;
    $('shareIcon').replaceChildren(icon({private:'lock', pending:'clock', live:'globe'}[status]));
    $('shareState').textContent = status === 'pending' ? 'Публикация' : labels[status];
    $('shareTime').textContent = !active() && state.expiresAt ? ' · до '+expires(state.expiresAt) : '';
    $('shareOpen').disabled = $('unpublish').disabled = busy;
    $('unpublish').hidden = !active();
    if (active()) {
      $('shareOpen').setAttribute('aria-haspopup','dialog');
      $('shareOpen').replaceChildren(icon('play'), 'Смотреть сцены');
      $('unpublish').textContent = status === 'pending' ? 'Отменить публикацию' : 'Снять с публикации';
      $('shareInfo').textContent = '«'+state.title+'» · '+numberOfScenes(state.clipIds.length)
        + (state.expiresAt ? ' · до '+expires(state.expiresAt) : '');
    }
    refreshSelection();
    clearTimeout(timer);
    if (status === 'pending') tick();
  }

  function tick() {
    const left = seconds();
    $('shareTime').textContent = left ? ' через '+left+' с' : ' · проверяем статус…';
    timer = setTimeout(left ? tick : refresh, left ? Math.max(50,deadline-performance.now()-(left-1)*1000) : 150);
  }
  function expire() {
    ++version;
    clearTimeout(timer);
    if (dialog.open) dialog.close();
    state = null;
    panel.dataset.state = 'expired';
    $('shareState').textContent = 'Срок хранения истёк';
    $('shareIcon').replaceChildren(icon('clock'));
    $('shareTime').textContent = '';
    $('shareInfo').textContent = 'Прошло 24 часа с загрузки. Для новой публикации загрузите видео заново.';
    error('shareError');
    $('shareOpen').hidden = $('unpublish').hidden = true;
    refreshSelection();
  }
  function accept(publication) {
    const changed = state && (active() !== (publication.state !== 'private')
      || publication.title !== state.title || String(publication.clipIds) !== String(state.clipIds));
    if (changed && dialog.open) dialog.close();
    job.publication = state = publication;
    // Wall clocks differ between devices. Count down from the server's own time.
    deadline = performance.now() + (state.availableAt - state.serverNow);
    clearTimeout(expiryTimer);
    if (state.expiresAt) expiryTimer = setTimeout(expire, state.expiresAt - state.serverNow);
    $('shareOpen').hidden = false;
    draw();
  }
  async function refresh(keepError = false) {
    if (!state || busy) return;
    const token = ++version;
    try {
      const info = await request(pathFor(job.id));
      if (token !== version) return;
      if (!keepError || state.state !== info.publication.state) error('shareError');
      accept(info.publication);
    } catch (e) {
      if (token !== version) return;
      error('shareError','Не удалось проверить видимость. '+e.message);
      if (state.state === 'pending') {
        clearTimeout(timer);
        timer = setTimeout(refresh,5000);
      }
    }
  }
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) player.pause();
    else refresh();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });

  function sync(next, items) {
    clips = items;
    // Re-ranking the same job must never restart the server countdown.
    if (job === next) return;
    ++version;
    clearTimeout(timer);
    clearTimeout(expiryTimer);
    if (dialog.open) dialog.close();
    job = next;
    state = null;
    busy = false;
    panel.hidden = training || job.demo || !job.publication;
    error('shareError');
    if (!panel.hidden) accept(job.publication);
    else refreshSelection();
  }
  function chooseClip(clip, button, play) {
    player.pause();
    $('sharePlaybackError').hidden = true;
    player.poster = clip.poster;
    player.src = clip.src;
    for (const row of $('shareList').children) row.setAttribute('aria-current',String(row === button));
    if (play) player.play().catch(e=>{
      if (e.name !== 'AbortError' && button.getAttribute('aria-current') === 'true') {
        $('sharePlaybackError').hidden = false;
      }
    });
  }
  player.onerror = () => { if (player.error) $('sharePlaybackError').hidden = false; };
  function validate() {
    $('publish').disabled = busy || !$('shareConsent').checked || !$('shareTitle').value.trim();
  }
  $('shareForm').oninput = validate;

  function open() {
    if (busy || !state) return;
    if (!active() && (!selection.size || selection.size > 12)) {
      const mark = $('list').querySelector('.mark[aria-pressed=true]') || $('list').querySelector('.mark');
      mark?.scrollIntoView({block:'center'});
      mark?.focus({preventScroll:true});
      return;
    }
    const byId = new Map(clips.map(clip=>[clip.id,clip]));
    picked = active() ? state.clipIds.map(id=>byId.get(id)) : [...selection.values()].sort(byTime);
    if (!picked.length || picked.some(item=>!item)) {
      return error('shareError','Не удалось открыть сцены. Обновите страницу.');
    }
    $('shareList').replaceChildren();
    for (const clip of picked) {
      const row = el('button');
      row.type = 'button';
      row.dataset.id = clip.id;
      const description = el('span');
      description.append(el('b','',clip.title),el('small','mono',range(clip)));
      row.append(thumbnail(clip),description,icon('play'));
      row.onclick = () => chooseClip(clip,row,true);
      $('shareList').append(row);
    }
    chooseClip(picked[0],$('shareList').firstElementChild,false);
    const link = job.sourceId ? ' и связь с фильмом MovieLens №'+job.sourceId : '';
    const scope = 'Зрители увидят выбранные сцены, название'+link+'. Исходник и описание не публикуются.';
    const end = state.expiresAt ? 'до '+expires(state.expiresAt) : 'на оставшийся срок хранения';
    $('shareHeading').textContent = active() ? 'Сцены для общей ленты' : 'Публикация в общей ленте';
    $('shareClipInfo').textContent = numberOfScenes(picked.length)+' · Сцены целиком, без подрезки.';
    $('sharePublicTitle').hidden = $('shareReadOnly').hidden = !active();
    $('sharePublicTitle').textContent = state.title;
    $('shareReadOnly').textContent = scope+' Чтобы изменить состав, снимите публикацию и выберите сцены заново.';
    $('shareForm').hidden = active();
    $('shareForm').reset();
    $('shareTitle').value = '';
    $('shareConsent').checked = false;
    $('shareAudience').textContent = scope;
    $('shareExpiry').textContent = 'В ленте через '+delay()+' с после подтверждения, '+end
      +'. Можно отменить или снять в любой момент.';
    error('shareFormError');
    setBusy(false);
    showDialog('shareDialog');
    dialog.scrollTop = 0;
  }
  $('shareOpen').onclick = $('shareShortcut').onclick = open;
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    if (dialog.open) return;
    player.pause();
    player.removeAttribute('src');
    player.removeAttribute('poster');
    player.load();
    $('shareList').replaceChildren();
    picked = [];
  };
  function setBusy(value) {
    busy = value;
    for (const button of dialog.querySelectorAll('[data-close],input')) button.disabled = value;
    $('unpublish').disabled = $('shareOpen').disabled = value;
    validate();
  }
  async function update(body) {
    if (busy || !state) return;
    const token = ++version;
    const path = pathFor(job.id)+'/publication';
    const pending = state.state === 'pending';
    setBusy(true);
    error('shareFormError');
    error('shareError');
    try {
      const result = body ? await post(path,body) : await request(path,{method:'DELETE'});
      if (token !== version) return;
      setBusy(false);
      accept(result.publication);
      panel.scrollIntoView({block:'nearest'});
      (body ? $('unpublish') : $('shareOpen')).focus({preventScroll:true});
      if (!body) speak(pending ? 'Публикация отменена.' : 'Сцены сняты с публикации.');
    } catch (e) {
      if (token !== version) return;
      setBusy(false);
      error(body ? 'shareFormError' : 'shareError',e.message);
      // A lost response can still mean that the server committed the change.
      refresh(true);
    }
  }
  $('shareForm').onsubmit = event => {
    event.preventDefault();
    validate();
    if (!dialog.open || active() || $('publish').disabled || !picked.length) return;
    update({title:$('shareTitle').value.trim(),clipIds:picked.map(item=>item.id),consent:true});
  };
  $('unpublish').onclick = () => { if (active()) update(); };
  return {sync,refreshSelection,label};
}
