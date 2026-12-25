import json

from playwright.sync_api import sync_playwright, expect

from common import arguments, artwork, launch

base, out = arguments()


with sync_playwright() as p:
    b = launch(p)
    context = b.new_context(viewport={'width': 1440, 'height': 1010}, device_scale_factor=1)
    page = context.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    def offline(route):
        req = route.request
        if req.url.startswith(base + '/'):
            return route.continue_()
        if not artwork(req):
            errors.append('unexpected external request ' + req.url)
        return route.abort()

    page.route('**/*', offline)

    def shot(name):
        page.wait_for_timeout(320)
        page.screenshot(path=out / ('watch-' + name + '.png'))

    def visit(q=''):
        page.goto(base + '/movies/' + q)
        page.wait_for_selector('.card')

    def checkSize():
        layout = page.evaluate("()=>{\n          let rs=document.querySelectorAll('header, dialog[open], #savedList, .card, .card>.ratings, .related-row');\n          return [...rs].filter(d=>d.clientWidth+2<d.scrollWidth).map(d=>[d.className || d.id,d.clientWidth,d.scrollWidth]);\n        }")
        assert not layout, (page.viewport_size, layout)

    def resize(w):
        page.set_viewport_size({'width': w, 'height': 860})
        page.wait_for_timeout(40)
        checkSize()

    def ids():
        return page.evaluate("JSON.parse(localStorage.getItem('cinatra.watchlist.v1')||'[]')")
    check = []
    visit()
    shot('start')
    for w in (1280, 1200, 1024, 820, 768, 570, 536, 465, 431, 417, 390, 360, 350, 320):
        resize(w)
    resize(390)
    shot('mobile')
    resize(1440)
    page.click('#openSaved')
    expect(page.locator('.saved-empty')).to_be_visible()
    page.keyboard.press('Escape')
    check.append('empty list and responsive')
    matrix = '.card[data-id="2571"]'
    page.click(matrix + ' .bookmark')
    expect(page.locator('#savedCount')).to_have_text('1')
    assert ids() == ['2571']
    page.click('#undo')
    assert ids() == []
    page.click(matrix + ' .bookmark')
    page.click(matrix + ' .rating.positive')
    page.locator("#retrieval summary").click()
    expect(page.locator('#compare')).to_be_visible()
    page.select_option('#chooseVideo', value='sintel')
    page.click('#showcase .bookmark')
    assert ids()[1] == '2571' and len(ids()) == 2
    assert page.locator('#profileCount').inner_text() == '1'
    page.reload()
    page.wait_for_selector('.card')
    page.select_option('#chooseVideo', value='sintel')
    expect(page.locator('#showcase .bookmark')).to_have_attribute('aria-pressed', 'true')
    check.append('quick + undo + hero + persistence')
    page.click('.card .bookmark')
    page.click('.card:nth-child(2) .bookmark')
    page.click('#openSaved')
    page.wait_for_selector('.saved-row')
    assert page.locator('#savedList .saved-row').count() == 4
    assert page.locator('.saved-row[data-id="2571"]').count() == 1
    assert page.locator('.watch-clips').count() >= 1
    assert page.locator('.watch-clips').first.get_attribute('href').startswith('/feed/?job=')
    shot('list')
    for w in (768, 536, 475, 390, 360, 320):
        resize(w)
    resize(390)
    shot('list-mobile')
    page.click('.saved-row[data-id="2571"] .profile-open')
    expect(page.locator('#movie .bookmark')).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#movie .rating.positive')).to_have_attribute('aria-pressed', 'true')
    shot('detail-mobile')
    page.click('#movie .bookmark')
    assert '2571' not in ids()
    page.click('#undo')
    assert '2571' in ids()
    page.keyboard.press('Escape')
    page.wait_for_selector('.saved-row[data-id="2571"]')
    page.click('.saved-row[data-id="2571"] .icon')
    assert '2571' not in ids()
    page.click('#undo')
    assert '2571' in ids()
    check.append('saved includes rated movies + clip links + detail actions + removal')
    page.click('#clearSaved')
    page.keyboard.press('Escape')
    assert len(ids()) == 4
    page.click('#clearSaved')
    page.click('#clearAll')
    assert not ids()
    page.click('#undo')
    assert len(ids()) == 4
    page.keyboard.press('Escape')
    page.click('#openProfile')
    page.click('#resetProfile')
    page.click('#reset')
    expect(page.locator('#profileCount')).to_have_text('0')
    assert len(ids()) == 4
    check.append('clear + undo + profile reset keeps saved')
    another = context.new_page()
    another.goto(base + '/movies/?q=80834')
    another.wait_for_selector('.card')
    target = another.locator('.card .bookmark').first
    expect(target).to_have_attribute('aria-pressed', 'true')
    target.click()
    expect(page.locator('#savedCount')).to_have_text('3')
    assert len(ids()) == 3
    another.close()
    isolated = b.new_page()
    isolated.goto(base + '/movies/')
    isolated.wait_for_selector('.card')
    expect(isolated.locator('#savedCount')).to_have_text('0')
    isolated.close()
    check.append('same browser tab sync + separate browser isolation')
    visit('?q=80834')
    page.click('.card .card-main')
    page.click('#movie .bookmark')
    assert '80834' in ids()
    page.keyboard.press('Escape')
    page.route('**/api/movies/saved?**', lambda route: route.fulfill(status=503, json={'error': 'Тестовая ошибка'}))
    page.click('#openSaved')
    page.wait_for_selector('#savedList button.action')
    assert '80834' in ids()
    page.unroute('**/api/movies/saved?**')
    page.click('#savedList button.action')
    page.wait_for_selector('.saved-row')
    assert len(ids()) == 4
    page.keyboard.press('Escape')
    check.append('error retry with no data loss')
    assert not errors, errors
    print('PASS', len(check), check)
    (out / 'watch-tests.json').write_text(json.dumps({'checks': check, 'jsErrors': errors}, ensure_ascii=False, indent=2), encoding='utf-8')
    b.close()
