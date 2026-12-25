"""Check a local multi-page Studio feed using disposable, independent profiles."""
import json
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use the port of an isolated test instance.')
endpoint = base + '/api/feed'
continuation = re.compile(re.escape(endpoint) + r'\?(?:[^&]+&)*cursor=')
limit = 12
checks, errors = [], []


def rows(data):
    return [(c['filmKey'], c['jobId'], c['id']) for c in data['clips']]


def unique(items):
    # Different uploads can both have a clip called "c1".
    assert len({(job, clip) for _, job, clip in items}) == len(items), 'Duplicate clip'


def read(api, params=None):
    response = api.get(endpoint, params=params)
    assert response.ok, response.status
    return response.json()


def walk(api, first):
    legacy = rows(read(api))
    result, cursors = [], set()
    by_film = {}
    data = first
    while True:
        page = data['page']
        batch = rows(data)
        assert page['total'] == len(legacy)
        assert len(batch) == min(limit, len(legacy) - len(result)) and batch
        for clip in data['clips']:
            film = clip['filmKey']
            by_film[film] = by_film.get(film, 0) + 1
            assert clip['sceneRank'] == by_film[film], 'Scene ranks restarted on a new page'
        result.extend(batch)
        token = page['nextCursor']
        if token is None:
            break
        assert isinstance(token, str) and token and token not in cursors, 'Missing or cyclic cursor'
        cursors.add(token)
        data = read(api, {'limit': limit, 'cursor': token})
    unique(result)
    assert result == legacy, 'Paginated feed differs from the full ranked feed'
    return result


def check_api(owner, other):
    first = read(owner, {'limit': limit})
    assert len(rows(first)) == limit and first['page']['total'] > 3 * limit, 'Use the full demo library'
    original = walk(owner, first)
    checks.append('API pages reproduce every legacy clip in order, with unique clip keys and cursors')

    fresh = read(owner, {'limit': limit})
    params = {'limit': limit, 'cursor': fresh['page']['nextCursor']}
    read(other, {'limit': limit})
    rejected = other.get(endpoint, params=params)
    assert rejected.status == 410 and not rejected.json().get('clips')
    scoped = base + '/api/jobs/' + original[0][1] + '/clips'
    wrong_scope = owner.get(scoped, params={**params, 'mode': 'feed'})
    assert wrong_scope.status == 410 and not wrong_scope.json().get('clips')
    assert rows(read(owner, params)) == original[limit:2 * limit]
    checks.append('cursors cannot be reused in another profile or a single-film feed')

    # Pick a film with scenes still outstanding after the first page.
    later = {film for film, _, _ in original[limit:]}
    film, job, clip = next(item for item in original[:limit] if item[0] in later)
    token = read(owner, {'limit': limit})['page']['nextCursor']
    event = {'jobId': job, 'clipId': clip, 'type': 'dislike'}
    assert owner.post(base + '/api/events', data=event).ok
    try:
        # A snapshot issued before the hide may expire, but must never expose the film again.
        used = set()
        while token is not None:
            assert token and token not in used and len(used) < len(original)
            used.add(token)
            response = owner.get(endpoint, params={'limit': limit, 'cursor': token})
            if response.status == 410:
                break
            assert response.ok
            data = response.json()
            assert all(item[0] != film for item in rows(data))
            token = data['page']['nextCursor']
        hidden = walk(owner, read(owner, {'limit': limit}))
        assert set(hidden) == {item for item in original if item[0] != film}
        assert any(item[0] == film for item in rows(read(other)))
    finally:
        assert owner.post(endpoint + '/restore', data={'filmKey': film}).ok
    restored = walk(owner, read(owner, {'limit': limit}))
    assert set(restored) == set(original)
    checks.append('film exclusions hold across old and fresh pages, remain private and are reversible')
    return len(original)


def cards(page):
    items = page.locator('#feed .card').evaluate_all(
        'nodes => nodes.map(({dataset:d}) => [d.film, d.job, d.id])')
    unique(items)
    return list(map(tuple, items))


def current(page, index):
    # Verify the actual viewport as well as the accessible current-card marker.
    page.wait_for_function("""i => {
        const feed = document.querySelector('#feed'), rect = feed.getBoundingClientRect();
        const center = document.elementFromPoint(rect.left + rect.width/2, rect.top + rect.height/2);
        const selected = feed.querySelectorAll('.card[aria-current="true"]');
        return selected.length === 1 && selected[0] === feed.querySelectorAll('.card')[i]
            && center?.closest('.card') === selected[0];
    }""", arg=index)


def state(page, value):
    expect(page.locator('#pagination')).to_have_attribute('data-state', value)


def start(page):
    page.set_default_timeout(15000)
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.on('request', lambda r: errors.append('external request') if r.url.startswith('http')
            and not r.url.startswith(base + '/') else None)
    expected = rows(read(page.request))
    with page.expect_response(lambda r: r.url.startswith(endpoint + '?')) as initial:
        page.goto(base + '/feed/?play=1')
    assert parse_qs(urlsplit(initial.value.url).query) == {'limit': [str(limit)]}
    assert initial.value.ok and rows(initial.value.json()) == expected[:limit]
    expect(page.locator('#feed')).to_have_attribute('aria-busy', 'false')
    state(page, 'idle')
    current(page, 0)
    assert cards(page) == expected[:limit]
    return expected


def scroll_to(page, index):
    page.locator('#feed .card').nth(index).evaluate(
        "el => el.scrollIntoView({block:'start',behavior:'instant'})")
    current(page, index)


def keyboard(page):
    expected = start(page)
    requests = []
    page.on('request', lambda r: requests.append(r.url) if continuation.match(r.url) else None)
    player = page.locator('#feed .card video').nth(8).element_handle()
    for i in range(1, 9):
        page.keyboard.press('ArrowDown')
        current(page, i)
    expect(page.locator('#feed .card')).to_have_count(2 * limit)
    state(page, 'idle')
    current(page, 8)
    assert len(requests) == 1 and cards(page) == expected[:2 * limit]
    assert player.evaluate('video => video.isConnected')
    checks.append('keyboard loads the next page once, preserving the active player and its position')

    for i in range(9, limit + 1):
        page.keyboard.press('PageDown')
        current(page, i)
    page.keyboard.press('ArrowUp')
    current(page, limit - 1)
    before = cards(page)
    film = before[limit - 1][0]
    remaining = [row for row in before if row[0] != film]
    neighbour = min((i for i, item in enumerate(before) if item[0] != film),
                    key=lambda i: (abs(i - (limit - 1)), -i))
    retained = page.locator('#feed .card video').nth(neighbour).element_handle()
    page.locator('#feed .card .dislike').nth(limit - 1).focus()
    page.keyboard.press('Enter')
    expect(page.locator('#undo')).to_be_focused()
    assert cards(page) == remaining
    current(page, remaining.index(before[neighbour]))
    page.screenshot(path=out / 'pagination-hidden.png', animations='disabled')
    page.keyboard.press('Enter')
    expect(page.locator('#feed .card')).to_have_count(len(before))
    current(page, limit - 1)
    assert cards(page) == before and retained.evaluate('video => video.isConnected')
    checks.append('hide at the page boundary selects the nearest scene and undo restores the exact clip')


def mobile(page):
    expected = start(page)
    more = page.locator('#loadMore')
    page.route(continuation, lambda route: route.abort('failed'), times=1)
    with page.expect_event('requestfailed', predicate=lambda r: bool(continuation.match(r.url))) as failed:
        scroll_to(page, 8)
    state(page, 'error')
    expect(more).to_be_visible()
    expect(more).to_be_enabled()
    assert cards(page) == expected[:limit]
    current(page, 8)
    assert page.evaluate("""() => [...document.querySelectorAll('html,.global-row,nav,#pagination,#loadMore')]
        .every(el => el.scrollWidth <= el.clientWidth + 1)""")
    page.screenshot(path=out / 'pagination-retry-mobile.png', animations='disabled')
    with page.expect_response(continuation) as retry:
        more.click()
    assert retry.value.ok and retry.value.url == failed.value.url
    state(page, 'idle')
    current(page, 8)
    assert cards(page) == expected[:2 * limit]
    checks.append('mobile network failure keeps existing clips and the retry continues from the same cursor')

    scroll_to(page, 20)
    expect(page.locator('#feed .card')).to_have_count(3 * limit)
    state(page, 'idle')
    current(page, 20)
    assert cards(page) == expected[:3 * limit]
    page.screenshot(path=out / 'pagination-mobile.png', animations='disabled')
    checks.append('native scrolling appends the next page without jumps or repeated clips')

    page.route(continuation, lambda r: r.fulfill(status=410, json={'error': 'expired'}), times=1)
    scroll_to(page, 32)
    state(page, 'expired')
    assert cards(page) == expected[:3 * limit]
    # A new feed starts with the remaining cards, excluding only those
    # actually displayed on screen during this walk, not every fetched page.
    remaining = rows(read(page.request))
    with page.expect_response(lambda r: r.url.startswith(endpoint + '?') and not continuation.match(r.url)) as fresh:
        more.click()
    assert fresh.value.ok
    state(page, 'idle')
    expect(page.locator('#feed .card')).to_have_count(limit)
    current(page, 0)
    assert cards(page) == rows(fresh.value.json()) == remaining[:limit]
    assert len(remaining) < len(expected) and len(remaining) > len(expected) - 3 * limit
    checks.append('expired cursor offers an explicit restart without mixing stale and fresh results')


with sync_playwright() as p:
    browser = launch(p)
    try:
        owner, other = browser.new_context(), browser.new_context()
        total = check_api(owner.request, other.request)
        owner.close()
        other.close()
        keyboard(browser.new_page(viewport={'width': 1366, 'height': 768}, reduced_motion='reduce'))
        mobile(browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True,
                                has_touch=True, reduced_motion='reduce'))
        assert not errors, errors
    finally:
        browser.close()

report = {'checks': checks, 'total': total, 'jsErrors': errors}
(out / 'pagination.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print('PASS', len(checks), checks)
