"""Exercise delivery, exclusion and immediate reload on a disposable local profile."""
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, _ = arguments()
port = urlsplit(base).port
if port in (None, 3000) or urlsplit(base).hostname != '127.0.0.1':
    raise SystemExit('Use http://127.0.0.1 on an isolated local test port.')
endpoint = base + '/api/feed'
first_page = endpoint + '?limit=12'
current = '.card[aria-current=true]'
errors = []


def keys(data):
    return {(c['jobId'], c['id']) for c in data['clips']}


def read(api, url=endpoint):
    reply = api.get(url)
    assert reply.ok, (reply.status, url)
    return reply.json()


def visible(page):
    card = page.locator(current)
    expect(card).to_be_visible()
    return card


def visit(page, action):
    with page.expect_response(endpoint + '/shown') as receipt:
        action()
    assert receipt.value.ok
    card = visible(page)
    return card.get_attribute('data-job'), card.get_attribute('data-id')


def test_receipts(browser):
    context = browser.new_context()
    page = context.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(15000)
    original = read(page.request)
    total = len(original['clips'])
    assert total > 24
    with page.expect_response(first_page) as first:
        seen = [visit(page, lambda: page.goto(base + '/feed/?play=1'))]
    batch = first.value.json()
    assert batch['page']['total'] == total and len(batch['clips']) == 12
    for _ in range(2):
        seen.append(visit(page, lambda: page.keyboard.press('ArrowDown')))
    assert len(set(seen)) == 3
    stats = read(page.request, endpoint + '/engagement')
    assert stats['starts'] == stats['activeMs'] == stats['skipped'] == 0, stats
    # The immediate receipt and the one-second impression use different stores.
    assert not any(c['seen'] for c in read(page.request)['clips'])
    fresh = read(page.request)
    assert keys(fresh) == keys(original).difference(seen)
    assert len(keys(fresh).intersection(keys(batch))) == 9, 'Prefetched neighbours were suppressed'
    continued = read(page.request, first_page + '&cursor=' + batch['page']['nextCursor'])
    assert continued['page']['total'] == total
    assert not keys(continued).intersection(keys(batch))
    with page.expect_response(first_page) as reload:
        visit(page, lambda: page.locator('#refresh').click())
    result = reload.value.json()
    assert result['page']['total'] == result['funnel']['scenes'] == total - 3
    assert not keys(result).intersection(seen)
    print('Fast scroll, no play, prefetch, cursor and refresh OK', flush=True)
    page.close()
    context.close()


def test_reload(browser):
    context = browser.new_context()
    page = context.new_page()
    page.set_default_timeout(15000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    # Stall an unrelated legacy open and the first hide independently. The
    # browser must be able to replay the intent before fetching the new page.
    page.add_init_script("""(() => {
        const send = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (url === '/api/events' && options.method === 'POST') {
                const body = JSON.parse(options.body);
                if (body.type === 'open') return new Promise(() => {});
                if (body.type === 'dislike' && !sessionStorage.getItem('stalled')) {
                    sessionStorage.setItem('stalled', options.body);
                    return new Promise(() => {});
                }
            }
            return send(url, options);
        };
    })()""")
    visit(page, lambda: page.goto(base + '/feed/?play=1'))
    card = visible(page)
    film = card.get_attribute('data-film')
    card.locator('.play-overlay').click()
    expect(card.locator('.play-overlay')).to_be_hidden()
    card.locator('.dislike').click()
    payload = page.evaluate("JSON.parse(sessionStorage.getItem('stalled'))")
    assert payload and payload['type'] == 'dislike'
    with page.expect_response(first_page) as fresh:
        page.reload()
    assert film in [f['filmKey'] for f in fresh.value.json()['hiddenFilms']]
    assert all(c['filmKey'] != film for c in read(page.request)['clips'])
    # Restoring in a second tab invalidates the first tab's cached hidden list.
    other = context.new_page()
    visit(other, lambda: other.goto(base + '/feed/?play=1'))
    other.locator('#history').click()
    other.locator(f'#hidden-list [data-film="{film}"] button').click()
    expect(other.locator('#toast-message')).to_contain_text('Фильм возвращён', timeout=20000)
    page.bring_to_front()
    expect(page.locator('#history')).not_to_have_class('has-hidden', timeout=12000)
    assert page.request.post(base + '/api/events', data=payload).ok
    assert not read(page.request)['hiddenFilms']
    page.locator('#history').click()
    with page.expect_response(first_page) as reset:
        page.locator('#reset').click()
    assert not reset.value.json()['hiddenFilms']
    assert page.request.post(base + '/api/events', data=payload).ok
    assert not read(page.request)['hiddenFilms']
    print('Immediate hard reload, replay, cross-tab undo and reset OK', flush=True)
    context.close()


def test_undo_again(browser):
    # Undo reuses the exact slot. It needs a new receipt if the original
    # impression was consumed before the film was hidden.
    for scoped in (False, True):
        page = browser.new_page(viewport={'width':390,'height':844})
        page.on('pageerror', lambda e: errors.append(str(e)))
        job = read(page.request)['clips'][0]['jobId']
        url = base + '/feed/' + ('?job='+job if scoped else '?play=1')
        acknowledgements = {}
        def remember(response):
            if response.url == endpoint + '/shown':
                acknowledgements[response.request.post_data_json['display']] = response.ok
        page.on('response', remember)
        if not scoped:
            # Deliver the next card's receipt during undo, before restore
            # returns. It cannot stand in for a receipt on the original clip.
            page.add_init_script("""(() => {
              const send = window.fetch.bind(window);
              let release, count = 0;
              const gate = new Promise(resolve => { release = resolve });
              addEventListener('click', e => { if (e.target.closest('#undo')) release(); }, true);
              window.fetch = async (url, options) => {
                if (url === '/api/feed/shown' && ++count === 2) {
                  window.hasNeighbourReceipt = true;
                  await gate;
                }
                return send(url, options);
              };
            })()""")
        seen = visit(page, lambda: page.goto(url))
        previous = next(iter(acknowledgements))
        assert seen not in keys(read(page.request))
        visible(page).locator('.dislike').click()
        expect(page.locator('#undo')).to_be_visible()
        if not scoped:
            page.wait_for_function('window.hasNeighbourReceipt === true')
        with page.expect_response(endpoint + '/restore') as restored:
            page.click('#undo')
        replacements = {r['previous']:r['current'] for r in restored.value.json()['replacements']}
        token = replacements[previous]
        assert token != previous
        if token not in acknowledgements:
            with page.expect_response(lambda r: r.url == endpoint + '/shown' and
                                      r.request.post_data_json['display'] == token):
                pass
        assert acknowledgements[token]
        again = visible(page)
        assert (again.get_attribute('data-job'), again.get_attribute('data-id')) == seen
        assert seen not in keys(read(page.request))
        page.reload()
        assert seen not in keys(read(page.request))
        page.close()
    print('Undo, new impression, scoped or personal reload without duplicates OK', flush=True)


def test_scope(browser):
    page = browser.new_page(viewport={'width': 390, 'height': 844})
    page.on('pageerror', lambda e: errors.append(str(e)))
    film = read(page.request)['clips'][0]
    job = film['jobId']
    path = base + '/api/jobs/' + job + '/clips'
    before = read(page.request, path)
    scoped = path + '?mode=feed&limit=12'
    k = visit(page, lambda: page.goto(base + '/feed/?job=' + job))
    after = read(page.request, scoped)
    assert k not in keys(after) and k not in keys(read(page.request))
    assert keys(before) == keys(read(page.request, path))
    assert k in keys(read(page.request, path + '?mode=feed'))
    if film.get('movieId'):
        assert k in keys(read(page.request, base + '/api/movies/' + film['movieId'] + '/clips'))
    assert read(page.request, endpoint + '/engagement')['impressions'] == 0
    print('Scoped delivery, editor and movie gallery OK', flush=True)
    page.close()


def test_embed(browser):
    # The top page is fulfilled locally. Only the test Studio serves the frame.
    # localhost and 127.0.0.1 form distinct sites, both trusted on loopback.
    shell = f'http://localhost:{port}'
    page = browser.new_page(extra_http_headers={'X-Forwarded-Proto': 'https'})
    page.context.grant_permissions(['local-network-access'], origin=shell)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.route(shell + '/embed', lambda r: r.fulfill(content_type='text/html',
               body=f'<iframe src="{base}/feed/?play=1" width="980" height="650"></iframe>'))
    page.goto(shell + '/embed')
    frame = page.frame_locator('iframe')
    card = visible(frame)
    film = card.get_attribute('data-film')
    assert any(c['name'] == '__Host-cinatra-frame' and c['httpOnly'] and c['secure'] and
               c.get('partitionKey') == 'http://localhost' for c in page.context.cookies())
    card.locator('.dislike').click()
    expect(frame.locator('#undo')).to_be_visible()
    page.reload()
    visible(frame)
    frame.locator('#history').click()
    expect(frame.locator(f'#hidden-list [data-film="{film}"]')).to_have_count(1)
    expect(frame.locator(f'.card[data-film="{film}"]')).to_have_count(0)
    print('Partitioned preview cookie and embedded reload OK', flush=True)
    page.close()


with sync_playwright() as playwright:
    browser = launch(playwright)
    try:
        test_receipts(browser)
        test_reload(browser)
        test_undo_again(browser)
        test_scope(browser)
        test_embed(browser)
        assert not errors, errors
    finally:
        browser.close()
