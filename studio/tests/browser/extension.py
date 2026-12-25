"""Exercise extra movie candidates on an isolated Studio with MovieLens latest-small."""
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use the port of an isolated test instance.')
movies = base + '/api/movies'
signals = movies + '/signals'
likes = ('1', '588', '364', '595', '2355', '4886')


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={'width': 1440, 'height': 1000}, reduced_motion='reduce')
    page = ctx.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    find = page.locator
    shortcut = find('#extension')
    chip = find('#channels button[data-channel="extension"]')
    titles = find('#channels button[data-channel="titles"]')
    dialog = find('#channelDialog')
    rows = find('#channelList .channel-film')

    def update(action):
        with page.expect_response(lambda r: r.url.startswith(movies + '?')
                                  and 'channel=' not in r.url) as response:
            action()
        assert response.value.ok
        data = response.value.json()
        expect(find('#results')).to_have_attribute('aria-busy', 'false')
        counts = {c['id']: c['count'] for c in (data.get('retrieval') or {}).get('channels', [])}
        if counts.get('extension'):
            assert 0 < counts['extension'] <= 32
            expect(shortcut).to_be_visible()
            expect(shortcut).to_contain_text('Ещё по вкусу')
            expect(find('#extensionTotal')).to_have_text(str(counts['extension']))
            expect(chip.locator('b')).to_have_text(str(counts['extension']))
        else:
            expect(shortcut).to_be_hidden()
            expect(chip).to_have_count(0)
        return data

    def browse(trigger, name, current):
        with page.expect_response(lambda r: r.url.startswith(movies + '?')
                                  and 'channel=' in r.url) as response:
            trigger.click()
        reply = response.value
        assert reply.ok
        params = parse_qs(urlsplit(reply.url).query, keep_blank_values=True)
        assert params['channel'] == [name] and 'q' not in params and params['offset'] == ['0']
        assert params['mode'] == ['personal']
        assert params['genre'] == parse_qs(urlsplit(page.url).query).get('genre', [''])
        data = reply.json()
        assert data['retrieval'] == current['retrieval'] and data['profile'] == current['profile']
        items = data['items']
        assert 0 < len(items) == data['total'] <= 32
        assert len({m['id'] for m in items}) == len(items)
        assert all(name in m['channels'] and m['id'] not in likes for m in items)
        expect(dialog).to_be_visible()
        expect(find('#channelList')).to_have_attribute('aria-busy', 'false')
        expect(rows).to_have_count(len(items))
        expect(find('#channelMore')).to_be_hidden()
        shown = rows.evaluate_all('nodes => nodes.map(b => [b.dataset.id, b.parentElement.value])')
        assert shown == [[m['id'], m['rank']] for m in items]
        expect(find('#channelList .channel-rank')).to_have_text(['№' + str(m['rank']) for m in items])
        if name == 'extension':
            expect(find('#channelTitle')).to_have_text('Ещё по вкусу')
            assert all(m['channels'] == ['extension'] for m in items)
        return items

    def close(trigger):
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        expect(trigger).to_be_focused()

    def layout(width, height, shot=None):
        page.set_viewport_size({'width': width, 'height': height})
        page.mouse.move(1, 1)
        page.evaluate('document.fonts.ready')
        overflow = page.evaluate("""() => [...document.querySelectorAll(
            'html, #catalog, .context, #extension, #retrieval, #channels, dialog[open], #channelList, .channel-film'
        )].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.id || el.className, el.clientWidth, el.scrollWidth])""")
        assert not overflow, (width, overflow)
        if shot:
            page.screenshot(path=out / shot, animations='disabled')

    try:
        cold = update(lambda: page.goto(base + '/movies/'))
        assert not cold['profile']
        expect(shortcut).to_be_hidden()
        for mid in likes:
            assert ctx.request.post(signals, data={'id': mid, 'weight': 1}).ok
        personal = update(page.reload)
        assert personal['retrieval']['focusGenre'] == 'Animation'
        expect(find('#profileCount')).to_have_text(str(len(likes)))
        expect(shortcut).to_be_visible()
        expect(chip).to_be_hidden()
        # The shortcut works with the explanation collapsed, even beyond page one.
        extra = browse(shortcut, 'extension', personal)
        for item in [extra[0], extra[-1]]:
            at_rank = ctx.request.get(movies, params={'offset': item['rank'] - 1, 'limit': 1})
            assert at_rank.ok and at_rank.json()['items'] == [item]
        for width in (700, 540, 360, 320):
            layout(width, 820)
        layout(430, 960, 'extension-mobile.png')
        rows.first.click()
        expect(find('#details')).to_be_visible()
        assert parse_qs(urlsplit(page.url).query)['movie'] == [extra[0]['id']]
        page.keyboard.press('Escape')
        expect(rows.first).to_be_focused()
        close(shortcut)

        layout(1440, 1000)
        find('#retrieval summary').click()
        expect(chip).to_be_visible()
        page.evaluate("""window.scrollBy(0, document.querySelector('#catalog').getBoundingClientRect().top
            - document.querySelector('header').offsetHeight - 24)""")
        layout(1440, 1000, 'extension-desktop.png')
        assert browse(chip, 'extension', personal) == extra
        close(chip)
        previous = browse(titles, 'titles', personal)
        assert {'3114', '78499'} <= {m['id'] for m in previous}
        assert {m['id'] for m in previous}.isdisjoint(m['id'] for m in extra)
        close(titles)

        # Every filter change must clear or update both access points together.
        animation = update(lambda: find('#genres select').select_option('Animation'))
        if shortcut.is_visible():
            local = browse(shortcut, 'extension', animation)
            assert all('Animation' in m['genres'] for m in local)
            close(shortcut)
        update(lambda: find('#genres [data-genre=""]').click())
        update(find('#plain').click)
        expect(shortcut).to_be_hidden()
        update(find('#personal').click)
        expect(shortcut).to_be_visible()
        update(find('#onlyClips').click)
        expect(shortcut).to_be_hidden()
        update(lambda: page.goto(base + '/movies/?q=Toy%20Story'))
        expect(shortcut).to_be_hidden()
        assert ctx.request.delete(signals).ok
        reset = update(lambda: page.goto(base + '/movies/'))
        assert not reset['profile'] and reset['retrieval'] == cold['retrieval']
        expect(shortcut).to_be_hidden()
        assert not errors, errors
        print('PASS extra movies, original ranks, keyboard navigation, title source and filters',
              len(extra), 'extra films')
    finally:
        page.close()
        assert ctx.request.delete(signals).ok
        ctx.close()
        browser.close()
