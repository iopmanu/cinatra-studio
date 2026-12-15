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
        jobs = data['showcase']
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
    lead = scenes.value.json()['clips'][0]
    video = find('#sceneVideo')
    expect(video).to_have_attribute('src', lead['src'])
    expect(find('.scene-ranking')).to_contain_text(lead['rankReason'])
    assert not plays, plays
    shot(1440, 'gallery')
    shot(320, 'gallery-mobile')
    with page.expect_response(events) as opened:
        video.evaluate('v=>v.play()')
    assert opened.value.ok
    video.evaluate('v=>v.pause()')
    with page.expect_response(events) as finished:
        video.evaluate('v=>{v.playbackRate=6; return v.play()}')
    assert finished.value.ok
    expect(video).to_have_js_property('ended', True)
    assert plays == [dict(jobId=lead['jobId'], clipId=lead['id'], type=t) for t in ('open','finish')], plays
    with page.expect_response(lambda r: r.url.startswith(movies)) as after:
        page.keyboard.press('Escape')
    check_shelf(after.value)
    assert not errors, errors
    print('PASS shelf order, real retrieval stats, like, modes, no passive events, open/pause/resume/finish, refresh')
    browser.close()
