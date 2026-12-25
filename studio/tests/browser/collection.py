"""Verify a larger silent library, cursor isolation and shared feedback in both feeds."""
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use an isolated test instance with the modern collection.')
url = base + '/api/feed'
filtered = base + '/feed/?collection=modern'

with sync_playwright() as p:
    browser = launch(p)
    context = browser.new_context(viewport={'width': 390, 'height': 820})
    client = context.request
    reference = client.get(url, params={'collection': 'modern'}).json()['clips']
    key = lambda c: (c['jobId'], c['id'])
    films = {c['filmKey'] for c in reference}
    assert len(reference) > 48 and 1 < len(films) < len(reference)
    assert len({c['filmKey'] for c in reference[:len(films)]}) == len(films)
    cursor, results = None, []
    while True:
        params = {'collection': 'modern', 'limit': 48}
        if cursor:
            params['cursor'] = cursor
        response = client.get(url, params=params)
        assert response.ok
        data = response.json()
        assert data['page']['total'] == len(reference)
        results.extend(map(key, data['clips']))
        cursor = data['page']['nextCursor']
        if not cursor:
            break
        assert len(results) < len(reference)
        assert client.get(url, params={'cursor': cursor, 'limit': 48}).status == 410
    assert results == list(map(key,reference)) and len(results) == len(set(results))

    # A whole-film link widens the timeline only for public demo files.
    candidate = next(c for c in reference if c.get('multipart'))
    path = base+'/api/jobs/'+candidate['jobId']+'/clips'
    whole = client.get(path, params={'mode': 'feed','film':1,'limit':12}).json()
    work = [c for c in reference if c['filmKey'] == candidate['filmKey']]
    assert whole['page']['total']==len(work)>12
    assert all(c['filmKey'] == candidate['filmKey'] for c in whole['clips'])
    assert len({c['jobId'] for c in work}) > 1
    token = whole['page']['nextCursor']
    assert client.get(path, params={'mode':'feed','limit':12,'cursor':token}).status == 410
    second = client.get(path,params={'mode':'feed','film':1,'limit':12,'cursor':token}).json()
    assert not set(map(key,second['clips'])) & set(map(key,whole['clips']))
    page = context.new_page()
    page.set_default_timeout(12000)
    page.goto(base+'/feed/?play=1')
    toggle = page.locator('.collection-toggle').first
    expect(toggle).to_have_attribute('href', '/feed/?collection=modern')
    with page.expect_response(lambda r: '/feed/shown' in r.url and r.request.method == 'POST') as shown:
        toggle.click()
        page.wait_for_url(filtered)
    assert shown.value.ok
    first = page.locator('#feed article').first
    film = first.get_attribute('data-film')
    assert film in films
    for width in (320,390,1365):
        page.set_viewport_size({'width':width, 'height':820})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.screenshot(path=out/f'modern-{width}.png')
    first.locator('.dislike').click()
    page.reload()
    expect(page.locator('#feed article').first).to_be_visible()
    for query in ('', '?collection=modern'):
        current = client.get(url+query).json()
        assert film in {h['filmKey'] for h in current['hiddenFilms']}
        assert not any(c['filmKey']==film for c in current['clips'])
    print('OK',len(results),'scenes',len(films),'groups, cursor isolation, refresh and shared hide')
    browser.close()
