"""Explicit preferences, competing writes and profile isolation using a disposable Studio."""
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use a disposable QA instance')


def check(browser, width, height):
    context = browser.new_context(viewport={'width': width, 'height': height}, reduced_motion='reduce')
    page = context.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base + '/') else r.abort())
    find, req = page.locator, page.request

    def choose(id):
        return find('#pick-options [data-movie="' + id + '"]')

    def manual():
        data = req.get(base+'/api/movies?official=1&limit=3').json()
        return {m['id']:m['weight'] for m in data['profile'] if m['origin']=='manual'}

    def save(ids):
        return req.post(base+'/api/feed/favorites',data={'ids':ids})

    def layout(name):
        overflow = page.evaluate("""() => [...document.querySelectorAll(
          'html,dialog[open],#taste-picker,.picker-actions,#pick-options,#pick-chosen')].filter(n=>n.clientWidth && n.clientWidth+1<n.scrollWidth).map(n=>[n.id,n.clientWidth,n.scrollWidth])""")
        assert not overflow, overflow
        page.screenshot(path=out/(name+'-'+str(width)+'.png'))

    page.goto(base+'/feed/?play=1')
    toggle = find('.card[aria-current=true] .taste-toggle')
    toggle.click()
    fields, search, submit = find('#pick-options button'), find('#pick-search'), find('#pick-save')
    expect(fields).to_have_count(6)
    expect(submit).to_be_disabled()
    assert not manual()
    layout('initial')
    find('#pick-more').click()
    expect(fields).to_have_count(6)
    if req.get(base+'/api/feed/favorites').json()['catalogSize'] >= 87980:
        search.fill('Дюна 2021')
        expect(choose('254726')).to_be_visible()
        expect(choose('2021')).to_have_count(0)
        search.fill('Дюна (1984)')
        expect(choose('2021')).to_be_visible()
        expect(choose('254726')).to_have_count(0)
    search.fill('Матрица')
    expect(choose('2571')).to_be_visible()
    choose('2571').click()
    expect(find('#pick-chosen button')).to_have_count(1)
    search.fill('')
    expect(fields).to_have_count(6)
    expect(choose('2571')).to_have_attribute('aria-pressed','true')
    # Rank positions vary with the installed release and affinity tables.
    for key, title in [('356','Форрест Гамп'),('318','Побег из Шоушенка')]:
        if not choose(key).is_visible():
            search.fill(title)
        choose(key).click()
        if search.input_value():
            search.fill('')
            expect(fields).to_have_count(6)
        expect(choose(key)).to_have_attribute('aria-pressed','true')
    expect(find('#pick-chosen button')).to_have_count(3)
    expect(find('#pick-options button:disabled')).to_have_count(3)
    layout('picked')
    find('#pick-chosen button').first.click()
    choose('2571').click()
    assert not manual()
    with page.expect_response(lambda r: '/api/feed?limit=12' in r.url) as refreshed:
        submit.click()
    assert refreshed.value.json()['opinionCount']==3
    expect(find('#taste-dialog')).not_to_be_visible()
    expected = {'356':1, '2571':1, '318':1}
    assert manual()==expected
    assert save(['356','318']).json()['added']==0
    for bad in ([], ['356','356'], ['0'], [123], '318', ['318','356','2571','296']):
        assert save(bad).status==400
    toggle.click()
    expect(fields).to_have_count(6)
    for key in expected:
        expect(choose(key)).to_have_count(0)
    first = fields.first.get_attribute('data-movie')
    fields.first.click()
    fields.nth(1).click()
    # Simulate an explicit negative vote from the same user in another tab.
    assert req.post(base+'/api/movies/signals',data={'id':first,'weight':-1}).ok
    submit.click()
    expect(find('#pick-info')).to_contain_text('другой вкладке')
    expect(choose(first)).to_have_count(0)
    assert manual()==dict(expected,**{first:-1})
    hidden = fields.first.get_attribute('data-movie')
    assert req.post(base+'/api/feed/cinema/hide',data={'id':hidden,'requestId':'ab'*16}).ok
    assert save([hidden]).status==409
    assert hidden not in manual()
    page.keyboard.press('Escape')
    page.reload()
    toggle.click()
    expect(fields).to_have_count(6)
    expect(choose(hidden)).to_have_count(0)
    assert not errors,errors
    context.close()


with sync_playwright() as p:
    browser = launch(p)
    for viewport in [(1365,900),(390,844),(320,640)]:
        check(browser,*viewport)
    browser.close()
    print('OK: three explicit likes, cross-tab veto, idempotency, hidden titles and narrow viewports')
