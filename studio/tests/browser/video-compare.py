"""Compare both real ranking modes using bundled Night / Sintel demos and a fresh cookie."""
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use the port of an isolated test instance.')
catalog = '/api/movies'
scenes = catalog + '/80834/clips'
signals = base + catalog + '/signals'
popular = re.compile(re.escape(base + scenes) + r'\?(?:[^#]*&)?mode=popular(?:&|$)')


def matches(response, path, mode):
    url = urlsplit(response.url)
    return url.path == path and parse_qs(url.query).get('mode', ['personal']) == [mode]


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={'width': 1440, 'height': 960}, reduced_motion='reduce')
    page = ctx.new_page()
    page.set_default_timeout(12000)
    errors, events = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda req: events.append(req.url) if req.url == base + '/api/events' else None)
    page.add_init_script("""window.starts = 0;
        document.addEventListener('play', () => window.starts++, true);""")
    find = page.locator
    dialog = find('#rankComparison')
    summary = find('#rankSummary')
    rows = find('#rankRows .rank-row')
    retry = find('#rankRetry')
    video = find('#sceneVideo')
    shelf = find('#compareVideos')
    gallery = find('#compareScenes')

    def visit(query=''):
        page.goto(base + '/movies/' + query)
        expect(find('#results .card').first).to_be_visible()
        expect(gallery if 'movie=' in query else shelf).to_be_visible()
        expect(dialog).to_be_hidden()

    def paused():
        assert not events and page.evaluate('window.starts') == 0, events
        if video.is_visible():
            expect(video).to_have_js_property('paused', True)

    def close():
        dialog.locator('[data-close]').click()
        expect(dialog).to_be_hidden()
        paused()

    def compare(path, trigger=None, cold=False):
        is_shelf = path == catalog
        if trigger is None:
            trigger = shelf if is_shelf else gallery
        with page.expect_response(lambda r: matches(r, path, 'personal')) as first, \
                page.expect_response(lambda r: matches(r, path, 'popular')) as other:
            trigger.click()
        key = 'showcase' if is_shelf else 'clips'
        assert first.value.ok and other.value.ok
        personal, plain = (r.value.json()[key] for r in (first, other))
        expect(dialog).to_be_visible()
        expect(rows).to_have_count(len(personal))
        expect(retry).to_be_hidden()
        expect(summary).to_have_text(re.compile(r'\S'))
        # Match every displayed rank to its response by source and, for scenes, clip.
        def positions(items):
            return {(r['jobId'], '' if is_shelf else r['id']):
                    r['sourceRank' if is_shelf else 'sceneRank'] for r in items}

        left, right = positions(personal), positions(plain)
        assert len(left) == len(personal) == len(plain) == len(right) and left.keys() == right.keys()
        changed = sum(left[k] != right[k] for k in left)
        assert (changed == 0) == cold
        expect(summary).to_contain_text('совпадают' if cold else f'{changed} из {len(left)}')
        expect(find('#rankRows [aria-current="true"]')).to_have_count(1)
        shown = rows.evaluate_all("""nodes => nodes.map(({dataset:d}) =>
            [d.job, d.clip || '', Number(d.personal), Number(d.plain)])""")
        assert {(job, clip): (a, b) for job, clip, a, b in shown} == {
            k: (left[k], right[k]) for k in left
        }
        paused()
        return personal, plain

    def layout(width, height, name=None):
        page.set_viewport_size({'width': width, 'height': height})
        page.mouse.move(1, 1)
        page.evaluate('document.fonts.ready')
        overflow = page.evaluate("""() => [...document.querySelectorAll(
          'html, #showcase, dialog[open], #rankSummary, #rankRows, .rank-row, .movie-scenes'
        )].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.id || el.className, el.clientWidth, el.scrollWidth])""")
        assert not overflow, (width, overflow)
        if name:
            page.wait_for_function("""() => [...document.querySelectorAll('#rankRows img')]
                .filter(img => img.getBoundingClientRect().top < innerHeight)
                .every(img => img.complete && img.naturalWidth > 0)""")
            page.screenshot(path=out / name, animations='disabled')

    def capture(kind):
        layout(1440, 960, kind + '-desktop.png')
        for width in (860, 640, 360, 320):
            layout(width, 820)
        layout(412, 990 if kind == 'scenes' else 930, kind + '-mobile.png')

    def scene(clip, job='sintel'):
        return find(f'#rankRows .rank-row[data-job="{job}"][data-clip="{clip}"]')

    def select_scene(clip, current):
        scene(clip).click()
        expect(dialog).to_be_hidden()
        expect(find('#details')).to_be_visible()
        i = next(i for i, c in enumerate(current) if c['jobId'] == 'sintel' and c['id'] == clip)
        expect(video).to_have_attribute('src', current[i]['src'])
        expect(find('.scene-thumb').nth(i)).to_have_attribute('aria-pressed', 'true')
        expect(find('.scene-thumb').nth(i)).to_be_focused()
        paused()

    try:
        visit()
        compare(catalog, cold=True)
        close()
        visit('?movie=80834')
        compare(scenes, cold=True)
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        expect(gallery).to_be_visible()
        paused()

        assert ctx.request.post(signals, data={'id': '968', 'weight': 1}).ok
        visit()
        expect(find('#profileCount')).to_have_text('1')
        find('#chooseVideo').select_option('sintel')
        compare(catalog)
        night = find('#rankRows .rank-row[data-job="night"]')
        expect(night).to_have_attribute('data-personal', '1')
        expect(night).to_have_attribute('data-plain', '2')
        capture('shelf')
        night.click()
        expect(dialog).to_be_hidden()
        expect(find('#chooseVideo')).to_have_value('night')
        expect(find('#previews [data-job="night"]')).to_have_attribute('aria-pressed', 'true')
        expect(shelf).to_be_focused()
        paused()

        # Simulate a second tab removing the vote after this shelf was rendered.
        assert ctx.request.post(signals, data={'id': '968', 'weight': 0}).ok
        with page.expect_response(lambda r: matches(r, catalog, 'personal')) as refreshed:
            shelf.click()
        assert refreshed.value.json()['showcase'][0]['jobId'] != 'night'
        expect(summary).to_contain_text('при открытии')
        expect(night).to_have_attribute('data-personal', '1')
        expect(night).to_have_attribute('data-plain', '2')
        expect(night).to_have_attribute('aria-current', 'true')
        close()
        assert ctx.request.post(signals, data={'id': '968', 'weight': 1}).ok
        visit('?movie=80834')
        personal, plain = compare(scenes)
        expect(scene('c07')).to_have_attribute('data-personal', '1')
        expect(scene('c10')).to_have_attribute('data-plain', '1')
        capture('scenes')
        select_scene('c10', personal)

        # The same link in neutral mode selects the right source without changing mode.
        visit('?movie=80834&mode=popular')
        _, plain = compare(scenes)
        select_scene('c07', plain)
        expect(find('#plain')).to_have_attribute('aria-pressed', 'true')

        # A failed response or missing clip invalidates the whole comparison.
        def missing(route):
            data = route.fetch().json()
            data['clips'].pop()
            route.fulfill(json=data)

        def repeated(route):
            data = route.fetch().json()
            data['clips'][-1] = data['clips'][0]
            route.fulfill(json=data)

        for intercept in (lambda route: route.abort(), missing, repeated):
            page.route(popular, intercept, times=1)
            gallery.click()
            expect(retry).to_be_visible()
            expect(rows).to_have_count(0)
            compare(scenes, retry)
            close()

        # Hold the old request through close and reopen. A late error cannot replace the new rows.
        held = []
        page.route(popular, lambda route: held.append(route), times=1)
        with page.expect_request(lambda r: matches(r, scenes, 'popular')):
            gallery.click()
        close()
        assert len(held) == 1
        compare(scenes)
        held[0].abort()
        expect(rows).to_have_count(len(plain))
        expect(retry).to_be_hidden()
        close()

        # Different uploads may reuse a clip ID. Keep both and select by the pair.
        def extra_source(route):
            data = route.fetch().json()
            duplicate = next(c for c in data['clips'] if c['id'] == 'c07')
            data['clips'].append(dict(duplicate, jobId='fixture', shared=True,
                                      jobTitle='Вторая загрузка', sceneRank=len(data['clips']) + 1))
            route.fulfill(json=data)

        page.route(re.compile(re.escape(base + scenes) + r'(?:\?|$)'), extra_source)
        visit('?movie=80834')
        compare(scenes)
        expect(scene('c07')).to_have_attribute('aria-current', 'true')
        scene('c07', 'fixture').click()
        expect(dialog).to_be_hidden()
        expect(find('.scene-thumb').last).to_have_attribute('aria-pressed', 'true')
        expect(find('.scene-source small')).to_contain_text('Вторая загрузка')
        expect(find('.scene-source a[href^="/?job="]')).to_have_count(0)
        paused()
        assert not errors, errors
        print('PASS cold, shelf and scenes, personal and neutral picks, layout, no playback, '
              'retry, stale results and duplicate clip IDs')
    finally:
        page.close()
        assert ctx.request.delete(signals).ok
        ctx.close()
        browser.close()
