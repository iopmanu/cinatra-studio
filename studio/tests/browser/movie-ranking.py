"""Exercise the live shelf, retrieval counters and video playback in a fresh session."""
from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
movies = base + '/api/movies?'
events = base + '/api/events'
gallery = base + '/api/movies/80834/clips'
errors, plays = [], []

with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1440, 'height': 1060})
    page.set_default_timeout(10000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('request', lambda r: plays.append(r.post_data_json) if r.url == events and r.method == 'POST' else None)
    find = page.locator

    def check_shelf(response):
        data = response.json()
        films = {}
        for job in data['showcase']:
            key = job.get('shelfId',job['jobId'])
            films.setdefault(key, {**job,'jobId':key})
        jobs = list(films.values())
        expect(find('#results')).to_have_attribute('aria-busy', 'false')
        expect(find('#chooseVideo')).to_have_value(jobs[0]['jobId'])
        expect(find('.shelf-reason')).to_have_text(jobs[0]['reason'])
        expect(find('.shelf-context')).to_contain_text(jobs[0]['clipTitle'])
        assert find('#previews button').evaluate_all('items=>items.map(x=>x.dataset.job)') == [j['jobId'] for j in jobs]
        expect(find('#previews .thumb-rank')).to_have_text([str(j['sourceRank']) for j in jobs])
        r = data['retrieval']
        nums = find('#steps b').all_text_contents()
        assert [int(''.join(n.split())) for n in nums] == [r[k] for k in ['catalogSize','eligible','pool','ranked']]
        actual = sorted(int(''.join(n.split())) for n in find('#channels b').all_text_contents())
        assert actual == sorted(c['count'] for c in r['channels'] if c['count'])
        assert str(data['videoRanking']['selected']) in find('#videoStats').text_content()
        return data

    def shot(width, title):
        page.set_viewport_size({'width': width, 'height': 1060})
        page.evaluate('window.scrollTo(0,0)')
        assert page.evaluate("""() => [...document.querySelectorAll('html, #showcase, #retrieval, .retrieval-body, dialog[open]')]
            .every(x=>x.clientWidth+1>=x.scrollWidth)""")
        page.screenshot(path=out / ('ranking-' + title + '.png'))

    with page.expect_response(lambda r: r.url.startswith(movies)) as initial:
        page.goto(base + '/movies/')
    page.click('#retrieval summary')
    check_shelf(initial.value)
    shot(320, 'cold-mobile')
    shot(1440, 'cold')
    with page.expect_response(lambda r: r.url.startswith(movies)) as liked:
        page.click('.card[data-id="2571"] .positive')
    expect(find('#profileCount')).to_have_text('1')
    data = check_shelf(liked.value)
    assert data['videoRanking']['personalized']
    expect(find('.shelf-mode')).to_contain_text('Видео для вас')
    page.click('#dismiss')
    shot(1440, 'personal')
    with page.expect_response(lambda r: r.url.startswith(movies)) as plain:
        page.click('#plain')
    expect(find('#plain')).to_have_attribute('aria-pressed', 'true')
    assert not check_shelf(plain.value)['videoRanking']['personalized']
    expect(find('.shelf-mode')).to_contain_text('Без истории')
    shot(1440, 'plain')
    with page.expect_response(gallery) as scenes:
        page.goto(base + '/movies/?movie=80834')
    lead, skipped = scenes.value.json()['clips'][:2]
    video = find('#sceneVideo')
    expect(video).to_have_attribute('src', lead['src'])
    expect(find('.scene-ranking')).to_contain_text(lead['rankReason'])
    assert not plays, plays
    shot(1440, 'gallery')
    shot(320, 'gallery-mobile')
    def event(clip, kind):
        return dict(jobId=clip['jobId'], clipId=clip['id'], type=kind)

    def recorded(clip, kind):
        return page.expect_response(lambda r: r.url == events and r.request.post_data_json == event(clip, kind))

    # Seeking to the tail fires a real ended event but must never count as a full view.
    with recorded(skipped, 'open') as opened:
        find('.scene-thumb').nth(1).click()
    assert opened.value.ok
    video.evaluate('v=>v.currentTime=v.duration-.15')
    expect(video).to_have_js_property('ended', True)
    expect(video).to_have_js_property('controls', True)
    with recorded(lead, 'open') as opened:
        find('.scene-thumb').first.click()
    assert opened.value.ok
    # Writes are serialized. The next open is a barrier for any earlier finish.
    assert plays == [event(skipped, 'open'), event(lead, 'open')], plays

    # Resume a paused scene via its thumbnail without losing the native playhead.
    page.wait_for_timeout(350)
    position = video.evaluate('v=>{v.pause(); return v.currentTime}')
    assert position > 0
    find('.scene-thumb').first.click()
    assert video.evaluate('v=>v.currentTime') >= position
    with recorded(lead, 'finish') as finished:
        video.evaluate('v=>v.playbackRate=6')
    assert finished.value.ok
    expect(video).to_have_js_property('ended', True)
    expect(video).to_have_js_property('controls', True)
    # Scrubbing the completed scene must not reuse its old coverage to count it again.
    video.evaluate('v=>{v.currentTime=v.duration-.2; return v.play()}')
    expect(video).to_have_js_property('ended', True)
    with page.expect_response(lambda r: r.url.startswith(movies)) as after:
        page.keyboard.press('Escape')
    check_shelf(after.value)
    assert plays == [event(skipped, 'open'), event(lead, 'open'), event(lead, 'finish')], plays
    assert not errors, errors
    print('PASS shelf order, real retrieval stats, like, modes, no passive events, seek, change scene, resume, single finish, refresh')
    browser.close()
