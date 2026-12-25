import json

from playwright.sync_api import sync_playwright, expect

from common import arguments, launch

base, out = arguments()


with sync_playwright() as p:
    b = launch(p)
    context = b.new_context(viewport={'width': 1440, 'height': 1010}, device_scale_factor=1)
    page = context.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('request', lambda r: errors.append('external ' + r.url) if not r.url.startswith(base + '/') and r.url.startswith('http') else None)

    def shot(name):
        page.wait_for_timeout(240)
        page.screenshot(path=out / ('watch-' + name + '.png'))

    def ids():
        return page.evaluate("JSON.parse(localStorage.getItem('cinatra.watchlist.v1')||'[]')")

    def layout():
        errors = page.evaluate("()=>[...document.querySelectorAll('dialog[open], .related-row,.movie-tools,.related-row .ratings')].filter(d=>d.clientWidth+2<d.scrollWidth).map(d=>[d.className || d.id,d.clientWidth,d.scrollWidth])")
        assert not errors, errors
    checks = []
    page.goto(base + '/movies/')
    page.click('.card[data-id="2571"] .card-main')
    page.click('#findSimilar')
    page.wait_for_selector('.related-row')
    assert page.locator('.related-row').count() == 10
    assert not page.locator('.related-row[data-id="2571"]').count()
    assert page.locator('.similar-why').count() == 10
    assert 'Матрица' in page.locator('#movie .sub').inner_text()
    start = page.locator('.related-row').first.get_attribute('data-id')
    shot('related')
    checks.append('10 related titles with reasons excluding the seed')
    for width in (840, 536, 475, 412, 390, 360, 320, 390):
        page.set_viewport_size({'width': width, 'height': 855})
        layout()
    shot('related-mobile')
    page.click('.related-row .bookmark')
    assert ids() == [start]
    page.click('.related-row .rating.positive')
    expect(page.locator('.related-row .rating.positive').first).to_have_attribute('aria-pressed', 'true')
    assert page.locator('#details').is_visible()
    page.click('#undo')
    expect(page.locator('.related-row .rating.positive').first).to_have_attribute('aria-pressed', 'false')
    page.click('.related-row .rating.negative')
    original = page.locator(f'.related-row[data-id="{start}"]')
    expect(original).to_have_count(0)
    expect(page.locator('.related-row')).to_have_count(10)
    assert ids() == [start]
    page.click('#undo')
    expect(original.locator('.rating.negative')).to_have_attribute('aria-pressed', 'false')
    checks.append('bookmark + two ratings + undo without leaving list')
    page.click('.related-row .profile-open')
    expect(page.locator('#movie .bookmark')).to_have_attribute('aria-pressed', 'true')
    assert not page.locator('.related-row').count()
    page.click('#backToMovie')
    assert page.locator('.related-row').count() == 10
    assert page.evaluate("document.activeElement.closest('[data-id]').dataset.id") == start
    page.locator('.related-row .profile-open').last.click()
    page.click('#backToMovie')
    assert page.evaluate("document.getElementById('details').scrollTop") > 0
    page.click('#backToMovie')
    expect(page.locator('#movie #detailsTitle')).to_have_text('Матрица')
    checks.append('nested details, return focus and scroll')
    page.keyboard.press('Escape')
    page.select_option('#chooseVideo', value='sintel')
    page.click('#showcase .bookmark')
    page.click('#openSaved')
    page.click('.saved-row[data-id="80834"] .profile-open')
    page.click('#findSimilar')
    page.wait_for_selector('.related-row')
    assert page.locator('.similar-why').count() == 10
    assert 'Синтел' in page.locator('#movie .sub').inner_text()
    page.click('.related-row .bookmark')
    assert len(ids()) == 3
    page.keyboard.press('Escape')
    expect(page.locator('.saved-row')).to_have_count(3)
    page.keyboard.press('Escape')
    checks.append('open similar from saved + add and return')
    page.route('**/api/movies/similar?**', lambda route: route.fulfill(status=503, json={'error': 'Тестовая ошибка'}))
    page.click('.card[data-id="2571"] .card-main')
    page.click('#findSimilar')
    page.wait_for_selector('.related-list button.action')
    page.unroute('**/api/movies/similar?**')
    page.click('.related-list button.action')
    page.wait_for_selector('.related-row')
    assert page.locator('.related-row').count() == 10
    checks.append('retry for failed similar request')
    assert not errors, errors
    print('PASS', len(checks), checks)
    (out / 'watch-related-tests.json').write_text(json.dumps({'checks': checks, 'jsErrors': errors}, ensure_ascii=False, indent=2), encoding='utf-8')
    b.close()
