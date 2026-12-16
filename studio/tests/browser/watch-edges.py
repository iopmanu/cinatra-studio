import json

from playwright.sync_api import sync_playwright, expect

from common import arguments, launch

base, out = arguments()


with sync_playwright() as p:
    b = launch(p)

    def new():
        pg = b.new_page(viewport={'width': 390, 'height': 844})
        pg.set_default_timeout(6000)
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.on('request', lambda r: errors.append('external ' + r.url) if not r.url.startswith(base + '/') and r.url.startswith('http') else None)
        return pg
    errors = []
    checks = []
    page = new()
    page.goto(base + '/movies/')
    page.wait_for_selector('.card')
    page.evaluate("localStorage.setItem('cinatra.watchlist.v1',JSON.stringify(['1','1','bogus','80834','999999999','',null,42,'<div>']))")
    page.reload()
    page.wait_for_selector('.card')
    expect(page.locator('#savedCount')).to_have_text('3')
    page.click('#openSaved')
    expect(page.locator('.saved-row')).to_have_count(3)
    assert 'Фильм недоступен' in page.locator('#savedList').inner_text()
    page.click('.saved-row[data-id="999999999"] .icon')
    expect(page.locator('.saved-row')).to_have_count(2)
    page.keyboard.press('Escape')
    checks.append('sanitize invalid IDs + remove missing movie')
    page.evaluate("localStorage.setItem('cinatra.watchlist.v1',JSON.stringify(Array.from({length:100},(_,i)=>String(i+1))))")
    page.reload()
    page.wait_for_selector('.card')
    page.click('.card[data-id="2571"] .bookmark')
    expect(page.locator('#savedCount')).to_have_text('100')
    assert '100 фильмов' in page.locator('#message').inner_text()
    page.click('#openSaved')
    expect(page.locator('.saved-row')).to_have_count(100)
    for w in (1440, 1231, 967, 831, 536, 431, 390, 360, 351, 320):
        page.set_viewport_size({'width': w, 'height': 844})
        assert not page.evaluate('document.documentElement.scrollWidth>window.innerWidth'), w
        assert not page.evaluate("document.getElementById('saved').scrollWidth>document.getElementById('saved').clientWidth+2"), w
    page.click('#clearSaved')
    page.click('#clearAll')
    expect(page.locator('#savedCount')).to_have_text('0')
    page.close()
    checks.append('100 items and graceful cap + mobile widths')
    page = new()
    page.add_init_script("Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Blocked by user','SecurityError')}})")
    page.goto(base + '/movies/')
    page.wait_for_selector('.card')
    page.click('.card .bookmark')
    expect(page.locator('#savedCount')).to_have_text('0')
    assert 'Не удалось изменить список' in page.locator('#message').inner_text()
    page.click('.card .rating.positive')
    expect(page.locator('#profileCount')).to_have_text('1')
    checks.append('storage blocked with no false confirmation + ratings unaffected')
    page.close()
    page = new()
    page.goto(base + '/movies/?q=80834')
    page.wait_for_selector('.card')
    page.focus('.card .bookmark')
    page.keyboard.press('Enter')
    expect(page.locator('#savedCount')).to_have_text('1')
    page.focus('#openSaved')
    page.keyboard.press('Enter')
    page.wait_for_selector('.saved-row')
    page.focus('.saved-row .profile-open')
    page.keyboard.press('Enter')
    page.wait_for_selector('#findSimilar')
    page.focus('#findSimilar')
    page.keyboard.press('Enter')
    page.wait_for_selector('.related-row')
    page.keyboard.press('Escape')
    page.keyboard.press('Escape')
    expect(page.locator('#openSaved')).to_be_focused()
    checks.append('keyboard navigation and focus return')
    assert not errors, errors
    print('PASS', len(checks), checks)
    (out / 'watch-edge-tests.json').write_text(json.dumps({'checks': checks, 'jsErrors': errors}, ensure_ascii=False, indent=2), encoding='utf-8')
    b.close()
