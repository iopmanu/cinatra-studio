"""Genre emphasis, exact neutral gallery ranks, and cursor isolation on the full public fixture."""
from urllib.parse import urlencode, urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use a disposable QA instance')
api = base + '/api/feed?limit=12'
errors = []

with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000})
    page.set_default_timeout(10000)
    page.on('pageerror',lambda e: errors.append(str(e)))
    find = page.locator
    req = page.request

    def data(url):
        r = req.get(url)
        assert r.ok, (url, r.status)
        return r.json()

    def vote(movie, weight=1):
        assert req.post(base+'/api/movies/signals',data={'id':movie,'weight':weight}).ok

    def layout(name, width=1440, height=1000):
        page.set_viewport_size({'width':width,'height':height})
        overflow = page.evaluate("""() => [...document.querySelectorAll(
          'html,#feed,dialog[open],#feed .meta,#feed .source,.scene-ranking')].filter(n=>n.clientWidth && n.clientWidth+1<n.scrollWidth).map(n=>[n.className,n.clientWidth,n.scrollWidth])""")
        page.screenshot(path=out/(name+'.png'))
        assert not overflow, overflow

    normal = data(api)
    cold = data(api+'&taste=genres')
    keys = lambda r: [(c['jobId'],c['id']) for c in r['clips']]
    assert keys(cold)==keys(normal) and cold['page']['supportedGroups']==0
    for arg in ('&taste=x','&taste=genres&taste=genres'):
        assert req.get(api+arg).status==400
    for movie in ('1266','3681','2401'):
        vote(movie)
    focused = data(api+'&taste=genres')
    assert focused['page']['matchedLabels']==['Western']
    assert focused['page']['supportedGroups']==2, focused['page']
    assert {'49389','3133'}=={c['movieId'] for c in focused['clips'][:10] if c.get('genreMatch')}
    cursor = '&'+urlencode({'cursor':focused['page']['nextCursor']})
    for scope in ('','&collection=modern&taste=genres'):
        assert req.get(api+scope+cursor).status==410
    assert not set(keys(focused))&set(keys(data(api+'&taste=genres'+cursor)))
    vote('210',-1)
    assert data(api+'&taste=genres')['page']['supportedGroups']==0
    vote('210',0)
    page.goto(base+'/feed/?play=1')
    current = '.card[aria-current=true] '
    taste = find(current+'.taste-toggle')
    expect(taste).to_have_text('Мой вкус')
    taste.click()
    expect(find('#taste-dialog')).to_be_visible()
    expect(find('#apply-taste')).to_have_attribute('href','/feed/?taste=genres')
    find('#apply-taste').click()
    expect(taste).to_have_text('Вестерн ✓')
    expect(find(current+'.collection-toggle')).to_have_attribute('href','/feed/?collection=modern&taste=genres')
    layout('active')
    layout('mobile',375,812)
    taste.click()
    expect(find('#taste-status')).to_contain_text('Вестерн')
    layout('setting',320,660)
    find('#apply-taste').click()
    expect(taste).to_have_text('Мой вкус')
    page.goto(base+'/movies/?movie=80834')
    expect(find('.scene-ranking')).to_contain_text('№1')
    payload = data(base+'/api/movies/80834/clips')
    plain = data(base+'/api/movies/80834/clips?mode=popular')
    positions = {key:i+1 for i,key in enumerate(keys(plain))}
    assert payload['compared'] and payload['personalized']==(keys(plain)!=keys(payload))
    assert [c['plainRank'] for c in payload['clips']]==[positions.get(key) for key in keys(payload)]
    first = payload['clips'][0]['plainRank']
    if not payload['personalized']:
        expect(find('.scene-ranking')).to_contain_text('Порядок не изменился')
    elif first!=1:
        expect(find('.scene-ranking')).to_contain_text('без истории №'+str(first))
    layout('movie')
    for movie in ('1266','3681','2401'):
        vote(movie,0)
    vote('80834')
    page.reload()
    expect(find('.scene-ranking')).to_contain_text('Порядок не изменился')
    layout('unchanged',375,812)
    assert not errors, errors
    browser.close()
    print('OK: everyday and focused pages, cursor isolation, vote veto, neutral movie comparison')
