"""A disposable profile, real media playback and an independent observer."""
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit('Use the port of an isolated test instance.')
endpoint = base + '/api/feed/engagement'
current = '#feed .card[aria-current="true"]'
errors = []


def totals(client):
    result = client.get(endpoint)
    assert result.ok, result.status
    return result.json()


def wait_for(page, field, count):
    deadline = monotonic() + 6
    while True:
        stats = totals(page.request)
        if stats[field] == count:
            return
        assert monotonic() < deadline, (field, count, stats)
        page.wait_for_timeout(150)


with sync_playwright() as p:
    browser = launch(p)
    stranger = browser.new_context()
    page = browser.new_page(viewport={'width': 1366, 'height': 800})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.set_default_timeout(8000)
    with page.expect_response(lambda r: r.url == base + '/api/feed?limit=12') as first:
        page.goto(base + '/feed/?play=1')
    page.wait_for_selector('#feed .card[aria-current="true"]', state='attached')
    with page.expect_request(lambda r: r.url == base + '/api/events' and r.post_data_json['type'] == 'open'):
        page.evaluate("""s => {
            const first = document.querySelector(s);
            const video = first.querySelector('video');
            video.addEventListener('playing', () => document.querySelector('#next').click(), {once: true});
            first.querySelector('.play-overlay').click();
        }""", current)
    card = page.locator(current)
    assert page.locator('#feed .card').count() >= 4, 'Use a test library with at least four clips.'
    video = card.locator('video')
    play = card.locator('.play-overlay')
    forward = page.locator('#next')

    # Depart on playback, before the one-second threshold. Opening a video
    # is still a legacy event, but creates neither an impression nor a skip.
    expect(card).to_have_attribute('data-index', '1')
    clips = first.value.json()['clips']
    for i, clip in enumerate(clips):
        mark = page.locator(f'.card[data-index="{i}"] .source .exploration')
        assert mark.all_text_contents() == (['Открытие'] if clip.get('exploration') is True else [])
    wait_for(page, 'impressions', 1)
    stats = totals(page.request)
    assert stats['impressions'] == 1 and stats['starts'] == stats['skipped'] == 0 and stats['meanCoverage'] is None, stats

    video.evaluate("""v => {
        const skip = () => {
            if (v.currentTime < .45) return;
            v.removeEventListener('timeupdate', skip);
            document.querySelector('#next').click();
        };
        v.addEventListener('timeupdate', skip);
    }""")
    play.click()
    expect(card).to_have_attribute('data-index', '2')
    wait_for(page, 'skipped', 1)
    wait_for(page, 'impressions', 2)
    stats = totals(page.request)
    assert 0 < stats['activeMs'] < 2000 and stats['starts'] == 1, stats

    # Reaching the final frame by dragging the seek bar must not count as
    # viewing all the skipped content.
    play.click()
    page.wait_for_function("s => document.querySelector(s + ' video').currentTime >= .3", arg=current)
    video.evaluate("v => {v.currentTime = v.duration - .25}")
    expect(play).to_be_visible()
    card.locator('.interest').click()
    wait_for(page, 'interacted', 1)
    page.locator('#stats').click()
    expect(page.locator('#stats-content')).to_be_visible()
    stats = totals(page.request)
    assert stats['completed'] == stats['qualified'] == 0 and stats['starts'] == 2, stats
    page.locator('#close-stats').click()

    forward.click()
    expect(card).to_have_attribute('data-index', '3')
    wait_for(page, 'impressions', 3)
    play.click()
    expect(play).to_be_hidden()
    expect(play).to_be_visible(timeout=35000)
    wait_for(page, 'completed', 1)
    page.locator('#stats').click()
    expect(page.locator('#stats-content')).to_be_visible()
    stats = totals(page.request)
    assert stats['qualified'] == stats['completed'] == stats['interacted'] == 1, stats
    assert stats['impressions'] == stats['starts'] == 3, stats
    assert stats['meanCoverage'] is not None and 0 < stats['meanCoverage'] < 1, stats
    assert totals(stranger.request)['impressions'] == 0
    # Fetching a fresh ranking with watch history must neither fail nor
    # increase the view count. Display capabilities belong to a single session.
    refresh = page.request.get(base + '/api/feed?limit=12')
    assert refresh.ok, refresh.status
    display = refresh.json()['clips'][0]['display']
    sample = dict(display=display, visibleMs=1000, activeMs=0, coveredMs=0, departed=False)
    assert stranger.request.post(endpoint, data=sample).status == 410
    assert totals(page.request) == stats
    print('Playback statistics', stats)
    dialog = page.locator('#stats-dialog')
    assert page.locator('#stats-rows dd').all_text_contents() == [
        str(stats[k]) for k in ('impressions', 'starts', 'qualified', 'completed', 'skipped', 'interacted')]
    for key, flag in [('exploration', True), ('other', False)]:
        classified = [i for i in (1, 2, 3) if clips[i].get('exploration') is flag]
        n = len(classified)
        finished = int(3 in classified)
        rate = finished / n if n else None
        assert stats['segments'][key] == dict(impressions=n, starts=n, completed=finished, completionRate=rate)
        assert page.locator(f'#stats-segments [data-segment="{key}"] td').all_text_contents() == [
            str(n), str(n), f'{rate:.0%}' if n else '—']
    assert page.locator('#stats-unclassified').is_visible() == any(
        not isinstance(clip.get('exploration'), bool) for clip in clips[1:4])
    page.locator('#stats-help summary').click()
    for width in (1440, 1231, 1024, 901, 741, 560, 390, 320):
        page.set_viewport_size({'width': width, 'height': 740})
        for element in [dialog, page.locator('.global-row')]:
            assert element.evaluate("n => n.scrollWidth <= n.clientWidth"), width
        assert page.locator('.card .source').evaluate_all('nodes => nodes.every(n => n.scrollWidth <= n.clientWidth)')
    page.locator('#close-stats').click()
    page.locator('#history').click()
    with page.expect_response(lambda r: r.url == base + '/api/events' and r.request.method == 'DELETE'):
        page.locator('#reset').click()
    assert totals(page.request)['impressions'] == 0
    assert page.request.post(endpoint, data=sample).status == 410
    assert not errors, errors
    browser.close()
