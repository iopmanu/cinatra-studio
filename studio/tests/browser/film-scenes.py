"""MovieLens clip discovery. Uses bundled demos, a fresh session and no uploads."""
import json
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
catalog = base + '/api/movies?'
scenes = base + '/api/movies/80834/clips'
card = '.card[data-id="80834"]'
checks, errors = [], []

with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000})
    page.set_default_timeout(8000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    locate = page.locator

    def layout(width, name=None):
        page.set_viewport_size({'width': width, 'height': 1000 if width > 600 else 820})
        overflow = page.evaluate("""() => [...document.querySelectorAll(
            'html, #showcase, dialog[open], .movie-scenes, .scene-controls, .movie-tools'
        )].filter(x => x.clientWidth && x.scrollWidth > x.clientWidth + 1)
          .map(x => [x.id || x.className, x.clientWidth, x.scrollWidth])""")
        assert not overflow, (width, overflow)
        if name:
            page.screenshot(path=out / ('film-' + name + '.png'))

    with page.expect_response(lambda r: r.url.startswith(catalog)) as initial:
        page.goto(base + '/movies/')
    initial_data = initial.value.json()
    jobs = initial_data['showcase']
    linked = {j['sourceId'] for j in jobs if j['sourceId']}
    count = sum(j['count'] for j in jobs if j['sourceId'] == '80834')
    assert count >= 2, 'Install the bundled Sintel demo before running this check'
    titles = {j.get('shelfId',j['jobId']) for j in jobs}
    unlinked = next(j for j in jobs if not j['sourceId'] and j['jobId'] == j.get('shelfId',j['jobId']) and
                    sum(s.get('shelfId',s['jobId']) == j['jobId'] for s in jobs) == 1)
    expect(locate('#chooseVideo option')).to_have_count(len(titles))
    expect(locate('#chooseVideo')).to_have_value(jobs[0].get('shelfId',jobs[0]['jobId']))
    page.select_option('#chooseVideo', value=unlinked['jobId'])
    expect(locate('#showcase h2')).to_have_text(unlinked['title'])
    expect(locate('#showcase .primary')).to_have_attribute('href', '/feed/?job=' + unlinked['jobId'])
    expect(locate('#showcase .bookmark')).to_have_count(0)
    checks.append('select a standalone video without a MovieLens ID')

    with page.expect_response(lambda r: r.url.startswith(catalog)) as filtered:
        page.click('#onlyClips')
    assert parse_qs(urlsplit(filtered.value.url).query)['onlyClips'] == ['1']
    expect(locate('#onlyClips')).to_have_attribute('aria-pressed', 'true')
    expect(locate('#clipsTotal')).to_have_text(str(len(linked)))
    expect(locate('#chooseVideo option')).to_have_count(len(titles))
    expect(locate('#chooseVideo')).to_have_value(unlinked['jobId'])
    first_page = filtered.value.json()
    loaded = len(first_page['items'])
    while loaded < first_page['total']:
        with page.expect_response(lambda r: r.url.startswith(catalog)) as more:
            page.click('#more')
        query = parse_qs(urlsplit(more.value.url).query)
        assert query['onlyClips'] == ['1'] and query['offset'] == [str(loaded)]
        next_page = more.value.json()['items']
        assert next_page
        loaded += len(next_page)
        expect(locate('#results .card')).to_have_count(loaded)
    page.evaluate('window.scrollTo(0, 0)')
    expect(locate(card + ' .has-clips span').first).to_have_text(str(count))
    ids = locate('#results .card').evaluate_all('cards => cards.map(c => c.dataset.id)')
    assert '80834' in ids and set(ids) <= linked, ids
    assert 'onlyClips=1' in page.url
    layout(320, 'filter-mobile')
    layout(1440, 'filter')
    checks.append('filter and real source counts')

    with page.expect_response(scenes) as response:
        page.click(card + ' .card-main')
    clips = response.value.json()['clips']
    assert len(clips) == count
    expect(locate('.scene-thumb')).to_have_count(count)
    expect(locate('.scene-info b')).to_have_text(clips[0]['title'])
    expect(locate('.scene-info span')).to_have_text(re.compile(r'^\d+:\d{2}.* – \d+:\d{2}.*1 из ' + str(count)))
    video = locate('#sceneVideo')
    expect(video).to_have_attribute('src', clips[0]['src'])
    expect(video).to_have_js_property('paused', True)
    layout(1440, 'dialog')
    for width in (1000, 900, 860, 640, 536, 390, 360):
        layout(width)
    layout(320, 'dialog-mobile')
    locate('.scene-thumb').nth(1).click()
    expect(video).to_have_attribute('src', clips[1]['src'])
    expect(video).to_have_js_property('paused', False)
    expect(video).to_have_js_property('readyState', 4)
    page.click('.scene-controls button:first-child')
    expect(video).to_have_attribute('src', clips[0]['src'])
    expect(locate('.scene-controls button:first-child')).to_be_disabled()
    page.click('.scene-controls button:last-child')
    expect(video).to_have_attribute('src', clips[1]['src'])
    player = video.element_handle()
    page.click('#findSimilar')
    page.wait_for_selector('.related-row')
    assert player.evaluate('v => v.paused && !v.hasAttribute("src")')
    page.click('#backToMovie')
    expect(video).to_have_attribute('src', clips[1]['src'])
    expect(video).to_have_js_property('paused', True)
    locate('.scene-thumb').nth(1).click()
    expect(video).to_have_js_property('paused', False)
    page.keyboard.press('Escape')
    expect(locate('#details')).to_be_hidden()
    expect(video).not_to_have_attribute('src', re.compile('.+'))
    expect(video).to_have_js_property('paused', True)
    checks.append('scene playback and navigation, stop on related view or close, 320–1440 px')

    with page.expect_response(lambda r: r.url.startswith(catalog) and 'mode=popular' in r.url) as combined:
        page.goto(base + '/movies/?onlyClips=1&q=80834&genre=Animation&mode=popular')
    params = parse_qs(urlsplit(combined.value.url).query)
    for key, value in dict(onlyClips='1', q='80834', genre='Animation', mode='popular', offset='0').items():
        assert params[key] == [value], params
    expect(locate('#results .card')).to_have_count(1)
    expect(locate(card)).to_be_visible()
    checks.append('clip filter combined with search, genre and ranking mode')

    scenes += '?mode=popular'
    with page.expect_response(scenes) as popular:
        page.click(card + ' .card-main')
    expect(video).to_have_attribute('src', popular.value.json()['clips'][0]['src'])
    expect(locate('.scene-ranking')).to_contain_text('Без истории')
    page.keyboard.press('Escape')
    expect(locate('#details')).to_be_hidden()

    # Local fixtures exercise retry and shared permissions without publishing a file.
    page.route(scenes, lambda r: r.fulfill(status=503, json={'error': 'Тестовая ошибка'}))
    page.click(card + ' .card-main')
    expect(locate('.scene-status button')).to_be_visible()
    page.unroute(scenes)
    shared = {**clips[0], 'shared': True}
    page.route(scenes, lambda r: r.fulfill(json={'movieId': '80834', 'clips': [shared]}))
    page.click('.scene-status button')
    expect(locate('.scene-source small')).to_contain_text('Общий доступ')
    expect(locate('.scene-source a[href^="/?job="]')).to_have_count(0)
    expect(locate('.scene-source a[href^="/feed/?job="]')).to_have_count(1)
    expect(locate('.scene-strip')).to_be_hidden()
    page.unroute(scenes)
    checks.append('retry and shared single scene without Studio link (fixtures)')

    page.keyboard.press('Escape')
    expect(page).not_to_have_url(re.compile(r'[?&]movie='))
    # Two jobs for one film can have identically numbered clips.
    publication = {**next(j for j in jobs if j['jobId'] == shared['jobId']),
                   'jobId': 'fixture', 'title': 'Второй источник', 'shared': True, 'count': 1,
                   'clipId': shared['id']}
    duplicate = {**shared, 'jobId': publication['jobId'], 'jobTitle': publication['title']}
    # Only the initial page carries the showcase. Short lookups return cards.
    catalog_pattern = re.compile(re.escape(catalog) + r'(?!.*\bview=cards\b)')

    def add_source(route):
        data = route.fetch().json()
        data['showcase'].append(publication)
        route.fulfill(json=data)

    page.route(catalog_pattern, add_source)
    page.route(scenes, lambda r: r.fulfill(json={'movieId': '80834', 'clips': clips + [duplicate]}))
    page.reload()
    expect(locate(card + ' .has-clips span').first).to_have_text(str(count + 1))
    expect(locate('#clipsTotal')).to_have_text(str(len(linked)))
    page.select_option('#chooseVideo', value='fixture')
    expect(locate('#showcase .primary')).to_have_attribute('href', '/feed/?job=fixture')
    expect(locate('#showcase a[href^="/?job="]')).to_have_count(0)
    page.click('.spotlight-title')
    expect(locate('.scene-thumb').last).to_have_attribute('aria-pressed', 'true')
    expect(locate('.scene-source small')).to_contain_text(publication['title'])
    expect(locate('.scene-source a[href^="/?job="]')).to_have_count(0)
    locate('.scene-thumb').first.click()
    expect(locate('.scene-source a[href^="/?job="]')).to_have_count(1)
    page.unroute(catalog_pattern)
    page.unroute(scenes)
    checks.append('aggregate two sources, open the selected publication and change source (fixtures)')

    # The first recommendations can now all have scenes. Look further into
    # the real catalogue to exercise the empty state without pinning a title.
    def without_clips():
        chunk = initial_data['items']
        offset = 0
        while chunk and offset < 480:
            for movie in chunk:
                if movie['id'] not in linked and not movie.get('officialCount'):
                    return movie['id']
            offset += len(chunk)
            response = page.request.get(catalog + f'view=cards&offset={offset}&limit=24')
            assert response.ok, response.status
            chunk = response.json()['items']
        raise AssertionError('No film without clips among first 480 titles')

    empty_id = without_clips()
    page.goto(base + '/movies/?q=' + empty_id)
    page.click('.card[data-id="' + empty_id + '"] .card-main')
    expect(locate('.movie-details .source').last).to_contain_text('MovieLens')
    expect(locate('.missing-clips')).to_contain_text('пока нет сцен')
    expect(locate('.missing-clips a')).to_have_attribute('href', '/?upload=1&movie=' + empty_id)
    layout(320, 'empty-mobile')
    layout(1440, 'empty')
    page.click('.missing-actions button')
    expect(locate('#details')).to_be_hidden()
    expect(locate('#onlyClips')).to_have_attribute('aria-pressed', 'true')
    expect(locate('#query')).to_have_value('')
    expect(locate('#results .card').first).to_be_visible()
    checks.append('empty MovieLens entry links to a prefilled upload or a fresh filtered catalog')

    page.goto(base + '/feed/?job=sintel')
    page.locator('.card h2 a').first.click()
    expect(page).to_have_url(base + '/movies/?movie=80834')
    expect(locate('.scene-thumb')).to_have_count(count)
    page.reload()
    expect(locate('.scene-thumb')).to_have_count(count)
    page.keyboard.press('Escape')
    expect(page).to_have_url(base + '/movies/')
    checks.append('feed title opens the full gallery, link survives reload and clears on close')

    assert not errors, errors
    (out / 'film-scenes.json').write_text(json.dumps({'checks': checks, 'jsErrors': errors},
                                                   ensure_ascii=False, indent=2), encoding='utf-8')
    print('PASS', len(checks), checks)
    browser.close()
