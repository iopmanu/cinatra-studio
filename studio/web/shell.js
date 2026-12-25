// One set of destinations on every surface. The studio keeps its current
// project when the editor tab is pressed from its personal sort mode.
(() => {
  const bar=document.querySelector('header[data-view]');
  if(!bar)return;
  const view=bar.dataset.view;
  const training=view==='studio'&&new URLSearchParams(location.search).get('training')==='1';
  const link=(href,text,key)=>{
    const el=document.createElement('a');
    el.href=href;
    el.textContent=text;
    if(view===key)el.setAttribute('aria-current','page');
    return el;
  };
  const wrap=document.createElement('div');
  wrap.className='global-row';
  const brand=link('/feed/','','brand');
  brand.className='brand';
  brand.setAttribute('aria-label','CINATRA · Лента');
  brand.innerHTML='<img src="/mark.svg" width="32" height="32" alt=""><span>CINATRA</span>';
  const nav=document.createElement('div');
  nav.setAttribute('role','navigation');
  nav.setAttribute('aria-label','Разделы');
  nav.className='destinations';
  const editor=bar.querySelector('#editor')||link('/','Студия','studio');
  if(!training)nav.append(link('/feed/','Лента','feed'),link('/movies/','Фильмы','movies'));
  else brand.removeAttribute('href');
  nav.append(editor);
  const find=link('/find.html?scope=all','','find');
  find.id='findScenes';
  find.setAttribute('aria-label','Поиск фильмов и сцен');
  find.setAttribute('aria-keyshortcuts','Control+k Meta+k /');
  find.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/></svg><span>Поиск<span> фильмов и сцен</span></span><kbd aria-hidden="true">/</kbd>';
  const add=bar.querySelector('#add')||link('/?upload=1','','upload');
  add.className='new-video';
  add.setAttribute('aria-label','Загрузить видео');
  add.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 4v16M4 12h16"/></svg><span>Загрузить<span> видео</span></span>';
  wrap.append(brand,nav);
  if(!training)wrap.append(find);
  wrap.append(add);
  bar.replaceChildren(wrap);
  if(training)return;
  function search() {
    const input=document.getElementById('description');
    if(view!=='find'||!input)location.assign(find.href);
    else {input.focus();input.select();}
  }
  find.addEventListener('click',event=>{
    if(view!=='find'||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
    event.preventDefault();
    search();
  });
  window.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.altKey||event.isComposing||event.repeat||document.querySelector('dialog[open]'))return;
    const shortcut=(event.ctrlKey||event.metaKey)&&event.code==='KeyK';
    if(!shortcut&&(event.key!=='/'||event.ctrlKey||event.metaKey||
       event.target.closest('input,textarea,select,[contenteditable]')))return;
    event.preventDefault();
    search();
  });
})();
