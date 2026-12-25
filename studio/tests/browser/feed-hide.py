"""Exercise film-wide feedback in an isolated local browser profile."""
import json
import re
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
checks, errors = [], []
first_page = base + '/api/feed?limit=12'


def load_all():
    """Exercise the original full-library checks after walking the real feed."""
    page.wait_for_selector('#feed[aria-busy=false]')
    status = page.locator('#pagination')
    items = page.locator('#feed .card')
    while (state := status.get_attribute('data-state')) != 'end':
        assert state in ('idle', 'loading'), state
        n = items.count()
        items.last.evaluate("el => el.scrollIntoView({block:'start', behavior:'instant'})")
        page.wait_for_function("""n => document.querySelectorAll('#feed .card').length > n ||
            ['end','error','expired'].includes(document.querySelector('#pagination').dataset.state)""", arg=n)
    if items.count():
        items.last.evaluate("el => el.scrollIntoView({block:'start', behavior:'instant'})")
        expect(page.locator('#pageStatus')).to_be_visible()
        expect(page.locator('#next')).to_be_disabled()
        expect(page.locator('#loadMore')).to_be_hidden()
        items.first.evaluate("el => el.scrollIntoView({block:'start', behavior:'instant'})")
        expect(items.first).to_have_attribute('aria-current', 'true')


def load(path='/feed/?play=1'):
    page.goto(base + path)
    load_all()


def cards():
    return page.locator('.card').evaluate_all(
        'nodes => nodes.map(({dataset:d}) => [d.film, d.job, d.id])')


def current():
    return page.evaluate("""() => {
      const box = document.querySelector('#feed').getBoundingClientRect();
      const d = document.elementFromPoint(box.width / 2, box.top + box.height / 2).closest('.card').dataset;
      return [d.film, d.job, d.id];
    }""")


def summary(rows):
    text = page.locator('.feed-size:visible').inner_text()
    assert list(map(int, re.findall(r'\d+', text))) == [len({row[0] for row in rows}), len(rows)], text
    expect(page.locator('.card .counter').last).to_have_text(f'Место {len(rows)} из {len(rows)}')


def hide(index=0):
    page.locator('.dislike').nth(index).click()
    expect(page.locator('#undo')).to_be_visible()
    expect(page.locator('#toast-message')).to_contain_text('7 дней')


def refresh():
    with page.expect_response(first_page):
        page.click('#refresh')
    page.wait_for_selector('#feed[aria-busy=false]')


def reset():
    page.click('#history')
    with page.expect_response(first_page):
        page.click('#reset')
    load_all()


with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1366, 'height': 768}, reduced_motion='reduce')
    page.set_default_timeout(8000)
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.on('request', lambda req: errors.append(req.url) if req.url.startswith('http') and not req.url.startswith(base + '/') else None)
    load()
    original = cards()
    summary(original)
    if len(original) > 36:
        assert page.locator('#feed video').count() <= 25
        middle = len(original) // 2
        page.locator('#feed .card').nth(middle).evaluate("el => el.scrollIntoView({block:'start',behavior:'instant'})")
        expect(page.locator('.card[aria-current=true] video')).to_have_count(1)
        expect(page.locator('.card').nth(middle)).to_have_attribute('aria-current','true')
        assert current() == original[middle]
        page.keyboard.press('ArrowDown')
        assert current() == original[middle+1]
        page.locator('#feed .card').first.evaluate("el => el.scrollIntoView({block:'start',behavior:'instant'})")
        expect(page.locator('.card').first).to_have_attribute('aria-current','true')
        checks.append('bounded player count and keyboard navigation after a jump to the middle')
    assert len({r[0] for r in original}) >= 3, 'Use the multi-film demo library'
    # Include a film whose scenes are not contiguous. Check the exact nearest
    # neighbour and the original scroll position after an immediate undo.
    index = next(i for i, item in enumerate(original[1:-1], 1)
                 if item[0] != original[i+1][0] and sum(x[0] == item[0] for x in original) > 1)
    first = original[index][0]
    remaining = [r for r in original if r[0] != first]
    retained = page.locator('.card video').nth(index+1).element_handle()
    page.locator('.dislike').nth(index).focus()
    page.keyboard.press('Enter')
    expect(page.locator('#undo')).to_be_focused()
    assert cards() == remaining and current() == original[index+1]
    assert retained.evaluate('video => video.isConnected')
    summary(remaining)
    page.screenshot(path=out / 'feed-hidden.png')
    page.keyboard.press('Enter')
    expect(page.locator('.card')).to_have_count(len(original))
    assert cards() == original and current() == original[index]
    assert retained.evaluate('video => video.isConnected')
    summary(original)
    checks.append('all scenes hidden, nearest clip, keyboard undo and counters')

    # Inspect the DOM before the server acknowledges the write, then fail it.
    optimistic = []
    def fail_write(route):
        optimistic.append(cards() == [r for r in original if r[0] != original[-1][0]])
        route.fulfill(status=503, json={'error': 'offline'})
    page.route('**/api/events', fail_write, times=1)
    page.locator('.dislike').last.click()
    expect(page.locator('#toast-message')).to_contain_text('Не удалось скрыть')
    assert optimistic == [True] and cards() == original and current() == original[-1]
    summary(original)
    checks.append('optimistic removal and exact rollback on failed write')

    # A reload must not resurrect hidden films. Restore just one of two.
    hide()
    a = original[0][0]
    b = cards()[0][0]
    hide()
    refresh()
    load()
    assert not {a, b}.intersection(r[0] for r in cards())
    page.click('#history')
    expect(page.locator('#hidden-list li')).to_have_count(2)
    page.route('**/api/feed/restore', lambda route: route.fulfill(status=503, json={'error':'offline'}), times=1)
    page.click(f'#hidden-list [data-film="{a}"] button')
    expect(page.locator('#toast-message')).to_contain_text('Не удалось вернуть')
    assert not {a, b}.intersection(r[0] for r in cards())
    page.click('#history')
    page.click(f'#hidden-list [data-film="{a}"] button')
    expect(page.locator('#toast-message')).to_contain_text('Фильм возвращён')
    assert current()[0] == a and b not in {r[0] for r in cards()}
    page.click('#history')
    expect(page.locator('#hidden-list li')).to_have_count(1)
    page.keyboard.press('Escape')
    reset()
    assert set(map(tuple, cards())) == set(map(tuple, original))
    checks.append('refresh and page reload, individual restore, failed restore and reset')

    # This demo has no MovieLens id and must be grouped by file identity.
    local = next(row for row in original if row[0].startswith('file:'))
    url = '/feed/?job=' + quote(local[1], safe='')
    page.set_viewport_size({'width': 390, 'height': 844})
    load(url)
    subset = cards()
    assert subset and all(item[0] == local[0] for item in subset)
    hide()
    assert cards() == []
    expect(page.locator('#empty')).to_contain_text('7 дней')
    expect(page.locator('#fallback')).to_have_attribute('href', '/feed/?play=1')
    page.screenshot(path=out / 'feed-filtered-empty.png')
    load(url)
    expect(page.locator('#restore-empty')).to_have_text('Вернуть фильм')
    page.click('#restore-empty')
    # A full pass through the main feed can already have shown a scene from
    # this file. Explicit restore clears that film's 24-hour suppression.
    expect(page.locator('.card').first).to_be_attached()
    load_all()
    restored = cards()
    assert set(map(tuple, subset)) <= set(map(tuple, restored))
    assert set(map(tuple, restored)) == {tuple(row) for row in original if row[1] == local[1]}
    summary(restored)
    checks.append('filtered file-only feed, persistent empty state, back and restore')

    # Run to zero, without assuming a fixed number of demo movies.
    load()
    films = len({row[0] for row in cards()})
    for left in range(films - 1, -1, -1):
        hide()
        rows = cards()
        assert len({r[0] for r in rows}) == left
        if rows:
            summary(rows)
    expect(page.locator('#restore-empty')).to_have_text('Скрытые фильмы')
    page.click('#restore-empty')
    expect(page.locator('#hidden-list li')).to_have_count(films)
    page.screenshot(path=out / 'feed-hidden-history.png')
    for width in (320, 360, 390, 560, 740, 841, 1024, 1440):
        page.set_viewport_size({'width': width, 'height': 844})
        assert page.evaluate("""() => [document.documentElement, document.querySelector('.global-row'), document.querySelector('dialog')]
            .every(el => el.scrollWidth <= el.clientWidth + 1)"""), width
    page.click('#close')
    reset()
    assert len(cards()) == len(original)
    checks.append('all hidden, recover from empty feed, responsive history dialog')

    # Simulate another upload of the same movie and a public-only card.
    # Only the GET fixture is altered. The reaction still hits the real API.
    def shared_copy(route):
        response = route.fetch(url=base + '/api/feed')
        data = response.json()
        top = data['clips'][0]
        top['shared'] = True
        data['clips'].append({**top, 'jobId':'duplicate'})
        data['page'] = {'nextCursor': None, 'total': len(data['clips'])}
        route.fulfill(response=response, json=data)
    page.route(first_page, shared_copy, times=1)
    page.set_viewport_size({'width': 390, 'height': 844})
    load()
    duplicated = cards()
    assert duplicated[0][0] == duplicated[-1][0]
    summary(duplicated)
    expect(page.locator('.card .studio').first).to_be_hidden()
    expect(page.locator('nav .studio')).to_be_hidden()
    expect(page.locator('.brand')).to_have_attribute('href', '/feed/')
    hide()
    assert cards() == [row for row in duplicated if row[0] != duplicated[0][0]]
    summary(cards())
    page.screenshot(path=out / 'feed-mobile-undo.png')
    reset()
    checks.append('two source ids for one film, shared clip has no studio deep link')
    assert not errors, errors
    browser.close()

report = {'checks': checks, 'jsErrors': errors}
(out / 'feed-hide.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
print('PASS', len(checks), checks)
