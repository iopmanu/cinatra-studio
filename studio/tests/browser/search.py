"""Local search and editor navigation with a fresh browser profile and silent demo media."""
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated instance with the multilingual encoder and full sample library")
errors = []
path = base + "/find.html"


def local(route):
    if route.request.url.startswith(base + "/"):
        route.continue_()
    else:
        errors.append("Off-site request " + urlsplit(route.request.url).netloc)
        route.abort()


def ready(page):
    expect(page.locator('#results')).to_have_attribute('aria-busy','false',timeout=20000)
    expect(page.locator('#empty')).to_be_hidden()
    expect(page.locator('article')).to_have_count(18)
    expect(page.locator('article img').first).to_be_visible()
    assert page.locator('article img').first.evaluate("image=>image.decode().then(()=>image.naturalWidth>0)")


def fit(page):
    assert not page.evaluate("""() => ['html','.global-row','nav','.queue','.toolbar','form:not([hidden])'].filter(
        s=>{const e=document.querySelector(s);return e && e.clientWidth && e.scrollWidth>e.clientWidth+1})"""), page.viewport_size


def query(page,text):
    field = page.locator('#description')
    field.fill(text)
    with page.expect_response(path_search) as resp:
        field.press("Enter")
    ready(page)
    assert text not in page.url
    return resp.value.json()


path_search = base + '/api/search'
with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={'width':1366, 'height':850},reduced_motion='reduce')
    ctx.route('**/*',local)
    page = ctx.new_page()
    page.on('pageerror',lambda e: errors.append(str(e)))
    page.goto(path)
    ready(page)
    page.screenshot(path=out/'search.png')
    data = query(page, "Робот в городе")
    assert data['mode']=='sources'
    assert len({row['jobId'] for row in data['items']}) == 18
    assert len({row['movieId'] for row in data['items'] if row['movieId']}) < sum(bool(row['movieId']) for row in data['items'])
    with page.expect_response(path_search) as resp:
        page.locator('#library').click()
    ready(page)
    by_work = resp.value.json()
    ids = [x['movieId'] for x in by_work['items'] if x['movieId']]
    assert by_work['mode']=='library' and len(set(ids))==len(ids)
    data = query(page,"Полёт дракона")
    first = data['items'][0]
    assert first['jobTitle']=='Синтел',first['jobTitle']
    page.locator('article .preview').first.click()
    expect(page.locator('dialog')).to_be_visible()
    expect(page.locator('dialog video')).to_have_attribute('src',first['src'])
    assert page.locator('video').evaluate("v=>v.paused")
    page.screenshot(path=out/'preview.png')
    with page.expect_response(path_search) as resp:
        page.locator('#similar').click()
    ready(page)
    assert resp.value.json()['mode']=='similar'
    assert all(item['movieId']!=first['movieId'] for item in resp.value.json()['items'])
    page.locator('#return').click()
    ready(page)
    expect(page.locator('#description')).to_have_value("Полёт дракона")
    for width in [1366,1024,911,860,680,391,320]:
        page.set_viewport_size({'width':width,'height':800})
        fit(page)
        if width==391:
            page.screenshot(path=out/'search-mobile.png')
    page.locator('article .preview').first.click()
    fit(page)
    page.locator('#edit').click()
    expect(page.locator('#video')).to_have_attribute('src',first['src'])
    expect(page.locator('#findMoment')).to_be_visible()
    expect(page.locator('#list .active')).to_have_attribute('data-id',first['id'])
    if first['sourceStartSec']:
        expect(page.locator('#meta')).to_contain_text("Эпизод с")
        expect(page.locator('#origin')).to_contain_text("В фильме")
    fit(page)
    for width in [391,911,1024,1366]:
        page.set_viewport_size({'width':width,'height':800})
        fit(page)
    page.locator('#list .active .mark').click()
    expect(page.locator('#clear')).to_be_enabled()
    page.fill('#momentText','дракон')
    with page.expect_response(path_search) as resp:
        page.locator('#momentText').press('Enter')
    best = resp.value.json()['items'][0]
    expect(page.locator('#list .active')).to_have_attribute('data-id',best['id'])
    expect(page.locator('#clear')).to_be_enabled()
    page.screenshot(path=out/'editor.png')
    page.locator('#momentReset').click()
    expect(page.locator('#rank')).to_have_attribute('aria-pressed','true')
    page.locator('#nextPage').click()
    target = page.locator('#list article').last.get_attribute('data-id')
    page.goto(base + '/?job=' + first['jobId'] + '&clip=' + target)
    expect(page.locator('#list .active')).to_have_attribute('data-id',target)
    expect(page.locator('#previous')).to_be_enabled()
    expect(page.locator('#clear')).to_be_enabled()
    page.locator('#findScenes').click()
    expect(page).to_have_url(base + '/find.html?scope=all')
    expect(page.locator('#description')).to_be_visible()
    page.goto(base+'/feed/?play=1')
    card = page.locator('.card').first
    expect(card.locator('.similar')).to_be_visible()
    job = card.get_attribute('data-job')
    card.locator('.similar').click()
    ready(page)
    expect(page.locator('#modes')).to_be_hidden()
    assert job not in page.locator('article').evaluate_all("nodes=>nodes.map(n=>n.dataset.job)")
    page.goto(base+'/feed/?job='+first['jobId'])
    with page.expect_response(base+'/api/events'):
        page.locator('.dislike').first.click()
    page.goto(path)
    ready(page)
    data = query(page, "Полёт дракона")
    assert not any(item['movieId']==first['movieId'] for item in data['items'])
    page.reload()
    ready(page)
    assert page.locator('article strong').all_text_contents().count(first['jobTitle'])==0
    assert not errors, errors
    browser.close()
print("Search, grouping, similar, editor deep links, selection, hide and responsive layout OK")
