"""Open retrieval channels in a fresh browser on an isolated latest-small installation."""

from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
signals = base + '/api/movies/signals'
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use the port of an isolated test instance.')


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={'width': 1440, 'height': 940}, reduced_motion='reduce')
    page = ctx.new_page()
    page.set_default_timeout(10000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    find = page.locator
    panel = find('#channelDialog')
    rows = find('#channelList .channel-film')
    more = find('#channelMore')

    def load(query=''):
        page.goto(base + '/movies/' + query)
        expect(find('#results .card').first).to_be_visible()
        find('#retrieval summary').click()

    def chip(name):
        return find(f'#channels button[data-channel="{name}"]')

    def fetch(name, offset=0, **filters):
        with page.expect_response(lambda r: r.url.startswith(base + '/api/movies?')
                                  and 'channel=' in r.url) as reply:
            (more if offset else chip(name)).click()
        params = parse_qs(urlsplit(reply.value.url).query, keep_blank_values=True)
        assert 'q' not in params and params['channel'] == [name] and params['offset'] == [str(offset)]
        assert all(params[k] == [v] for k, v in filters.items())
        assert reply.value.ok
        data = reply.value.json()
        expect(panel).to_be_visible()
        expect(find('#channelList')).to_have_attribute('aria-busy', 'false')
        assert int(chip(name).locator('b').inner_text()) == data['total']
        expect(rows).to_have_count(offset + len(data['items']))
        visible = rows.evaluate_all('buttons => buttons.map(b => [b.dataset.id, b.parentElement.value])')
        assert visible[offset:] == [[m['id'], m['rank']] for m in data['items']]
        assert len(visible) == len({mid for mid, rank in visible})
        return data

    def close():
        page.keyboard.press('Escape')
        expect(panel).not_to_be_visible()

    def vote(mid, weight):
        assert ctx.request.post(signals, data={'id': mid, 'weight': weight}).ok

    def screenshot(width, height, name):
        page.set_viewport_size({'width': width, 'height': height})
        page.evaluate('document.fonts.ready')
        page.mouse.move(1, 1)
        assert page.evaluate("""() => [...document.querySelectorAll(
          'html, #catalog, #retrieval, #channels, #channelDialog, #channelList, .channel-film'
        )].every(el => el.scrollWidth <= el.clientWidth + 1)""")
        page.screenshot(path=out / name, animations='disabled')

    try:
        load()
        expect(chip('titles')).to_have_count(0)
        first = fetch('popular')
        assert first['total'] > 60 and len(first['items']) == 60
        fetch('popular', 60)
        expect(more).to_be_hidden()
        expect(rows.nth(60)).to_be_focused()
        rows.nth(60).click()
        expect(find('#details')).to_be_visible()
        page.keyboard.press('Escape')
        expect(rows.nth(60)).to_be_focused()
        close()
        expect(chip('popular')).to_be_focused()

        vote('1', 1)
        load()
        expect(find('#explain button')).to_have_text('«История игрушек 2»')
        linked = fetch('titles', mode='personal')
        assert {m['id'] for m in linked['items']} == {'3114', '78499'}
        for movie in linked['items']:
            at_rank = ctx.request.get(base + '/api/movies', params={
                'mode': 'personal', 'offset': movie['rank'] - 1, 'limit': 1,
            })
            assert at_rank.ok and at_rank.json()['items'][0]['id'] == movie['id']
        expect(find('#channelTitle')).to_have_text('Название и аудитория')
        expect(rows.first).to_contain_text('общая аудитория с «История игрушек»')
        expect(more).to_be_hidden()
        screenshot(1440, 900, 'channel-desktop.png')
        screenshot(390, 844, 'channel-mobile.png')
        rows.first.click()
        expect(find('#detailsTitle')).to_have_text('История игрушек 2')
        page.keyboard.press('Escape')
        expect(rows.first).to_be_focused()
        close()

        # A failed request can be retried. Closing a pending dialog must cancel it.
        page.route('**/api/movies?**channel=ease', lambda route: route.abort(), times=1)
        chip('ease').click()
        expect(more).to_have_text('Попробовать ещё раз')
        more.click()
        expect(rows).to_have_count(60)
        close()
        held = []
        page.route('**/api/movies?**channel=popular', lambda route: held.append(route), times=1)
        with page.expect_event('requestfailed', predicate=lambda r: 'channel=popular' in r.url):
            chip('popular').click()
            expect(find('#channelList')).to_have_attribute('aria-busy', 'true')
            close()
            assert len(held) == 1
            held[0].continue_()
        fetch('titles')
        close()

        # Another tab can change the active profile between two pages.
        fetch('popular')
        vote('2571', 1)
        more.click()
        expect(more).to_have_text('Обновить каталог')
        expect(rows).to_have_count(0)
        more.click()
        expect(panel).not_to_be_visible()
        expect(find('#profileCount')).to_have_text('2')

        load('?genre=Animation')
        filtered = fetch('titles', genre='Animation')
        assert all('Animation' in m['genres'] for m in filtered['items'])
        rows.first.click()
        find('#movie .ratings .positive').click()
        expect(find('#details')).not_to_be_visible()
        expect(panel).not_to_be_visible()
        expect(find('#profileCount')).to_have_text('3')
        load('?onlyClips=1')
        playable = fetch('playable', onlyClips='1')
        assert playable['total'] == int(find('#clipsTotal').inner_text())
        close()
        find('#plain').click()
        expect(chip('playable')).to_have_count(0)
        fetch('popular', mode='popular', onlyClips='1')
        close()
        assert not errors, errors
        print('PASS channel pagination, global ranks, focus, details, retry, cancellation, stale votes and filters')
    finally:
        page.close()
        assert ctx.request.delete(signals).ok
        ctx.close()
        browser.close()
