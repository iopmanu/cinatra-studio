"""Exercise discovery of official scenes without loading third-party assets or players."""
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use the port of an isolated test instance")
path = base + '/feed/cinema.html'
feed = base + '/api/feed/cinema'
errors = []


def ready(page):
    expect(page.locator('#current[data-movie]')).to_be_visible()
    expect(page.locator('#reload')).to_be_enabled()


def current(page):
    return page.locator('#current').get_attribute('data-movie')


def films(page):
    return page.locator('[data-movie]').evaluate_all("els=>els.map(n=>n.dataset.movie)")


def external(route):
    url = urlsplit(route.request.url)
    if route.request.url.startswith(base + '/'):
        route.continue_()
    else:
        if url.hostname != 'i.ytimg.com' or route.request.resource_type != 'image':
            errors.append('Unexpected external request ' + url.netloc)
        route.abort()


def overlaps(page):
    return page.evaluate("""() => ['html','.bar','.intro','#current','.copy','.controls','#grid'].filter(
        s=>{const e=document.querySelector(s);return e.scrollWidth>e.clientWidth+1})""")


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={'width': 1366, 'height': 768}, reduced_motion='reduce')
    ctx.route('**/*', external)
    page = ctx.new_page()
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.set_default_timeout(12000)
    with page.expect_response(feed + '/shown') as receipt:
        page.goto(path)
        ready(page)
        initial = films(page)
        assert len(initial) == len(set(initial)) == 9
        expect(page.locator('#current .art')).to_be_visible()
        expect(page.locator('#current .art-note')).to_have_text('Иллюстрация')
        expect(page.locator('#current img, video, audio, iframe, embed')).to_have_count(0)
    assert receipt.value.ok
    assert ctx.request.get(base + '/api/feed/engagement').json()['impressions'] == 0
    assert current(page) == initial[0]
    assert page.locator('.scene-tabs button').count() > 1
    external_link = page.locator('#current .primary')
    href = external_link.get_attribute('href')
    assert re.fullmatch(
        r'https://www\.(?:youtube\.com/watch\?v=[A-Za-z0-9_-]{11}|rottentomatoes\.com/m/[a-z0-9_-]{1,120}/videos/[A-Za-z0-9_-]{12})', href
    )
    page.locator('.scene-tabs button').nth(1).focus()
    page.keyboard.press('Enter')
    expect(page.locator('.scene-tabs [aria-pressed=true]')).to_be_focused()
    assert external_link.get_attribute('href') != href
    assert external_link.get_attribute('href') == page.locator('.poster').get_attribute('href')
    assert {'noopener','noreferrer'} <= set(external_link.get_attribute('rel').split())
    with page.expect_response(feed + '?limit=9'):
        page.reload()
    ready(page)
    assert initial[0] not in films(page)
    assert initial[-1] in films(page), 'preloading an invisible tile cannot count as a view'
    before = films(page)
    page.click('#grid .tile')
    assert current(page) == before[1]
    page.click('.like')
    expect(page.locator('.like')).to_have_attribute('aria-pressed', 'true')
    assert any(r['id'] == before[1] and r['weight'] == 1
               for r in ctx.request.get(base + '/api/movies?limit=1').json()['profile'])
    page.click('#more')
    expect(page.locator('[data-movie]')).to_have_count(18)
    assert len(set(films(page))) == 18 and set(before) <= set(films(page))
    hidden = current(page)
    with page.expect_response(feed + '/hide') as saved:
        page.click('.less')
    assert saved.value.ok
    expect(page.locator('#undo')).to_be_visible()
    assert hidden not in films(page)
    with page.expect_response(base + '/api/feed/restore') as restored:
        page.click('#undo')
    assert restored.value.json()['display']
    expect(page.locator('#current')).to_have_attribute('data-movie', hidden)
    with page.expect_response(feed + '/hide'):
        page.click('.less')
    page.reload()
    ready(page)
    expect(page.locator('#hidden')).to_be_visible()
    assert hidden not in films(page)
    with page.expect_response(feed + '?limit=9'):
        page.click('#reload')
    ready(page)
    assert hidden not in films(page)
    for width in (1440, 980, 768, 700, 560, 393, 360, 320):
        page.set_viewport_size({'width': width, 'height': 824})
        assert not overlaps(page), (width, overlaps(page))
        badge = page.locator('#current .art-note').bounding_box()
        studio = page.locator('#current .channel').bounding_box()
        assert studio['x'] + studio['width'] + 1 <= badge['x'], (width, studio, badge)
        if width in (1440, 393):
            page.screenshot(path=out / ('cinema-%d.png' % width), animations='disabled')
    page.click('#hidden')
    expect(page.locator('#list').get_by_role('button')).to_have_count(1)
    with page.expect_response(feed + '?limit=9'):
        page.locator('#list').get_by_role('button').first.click()
    ready(page)
    expect(page.locator('#hidden')).to_be_hidden()
    expect(page.locator('video, audio, iframe, embed')).to_have_count(0)
    assert not errors, errors
    print('PASS visible cards only, keyboard scene picker, likes, pagination, hide, restore, offline art, mobile')
    browser.close()
