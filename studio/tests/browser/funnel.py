"""Playwright coverage for the catalogue and scene explanations in a local feed."""
import json
import re

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch


base, out = arguments()
checks, errors = [], []
first_page = base + '/api/feed?limit=12'
with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1366, 'height': 768}, reduced_motion='reduce')
    page.set_default_timeout(8000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('request', lambda r: errors.append(r.url) if r.url.startswith('http') and not r.url.startswith(base + '/') else None)
    with page.expect_response(first_page) as request:
        page.goto(base + '/feed/?play=1')
    actual = request.value.json()
    assert len(actual['clips']) == min(12, actual['page']['total']) > 0
    panel = page.locator('#funnel')
    trigger = page.locator('.card .open-funnel').first

    def values(section):
        return [int(re.sub(r'\s', '', n)) for n in page.locator(section+' b').all_inner_texts()]

    def verify(f):
        trigger.click()
        expect(panel).to_be_visible()
        if f.get('catalogSize'):
            assert values('#catalog-counts') == [f[k] for k in ('catalogSize', 'eligible', 'pool', 'ranked')]
        assert values('#clip-counts') == [f[k] for k in ('shortlist', 'finalists', 'selected')]
        expect(page.locator('#available-clips')).to_contain_text(str(f['scenes']) + ' сцен')

    if actual.get('funnel'):
        assert actual['funnel']['scenes'] == actual['page']['total']
        verify(actual['funnel'])
        page.screenshot(path=out / 'feed-funnel-live.png')
        page.click('#close-funnel')
        checks.append('live ranking counts from local API')
        with page.expect_response(base + '/api/events'):
            page.locator('.interest').first.click()
        expect(page.locator('#refresh')).to_have_class(re.compile('changed'))
        trigger.click()
        expect(page.locator('#funnel-stale')).to_be_visible()
        page.click('#close-funnel')
        with page.expect_response(first_page) as refresh:
            page.click('#refresh')
        updated = refresh.value.json()
        assert updated['funnel']['personalized'] is True
        assert updated['funnel']['scenes'] == updated['page']['total']
        page.wait_for_selector('#feed[aria-busy=false]')
        verify(updated['funnel'])
        expect(page.locator('#funnel-stale')).to_be_hidden()
        page.click('#channel-details summary')
        page.click('#score-details summary')
        page.screenshot(path=out / 'feed-funnel-personal.png')
        page.click('#close-funnel')
        page.locator('.explanation summary').first.click()
        first = updated['clips'][0]
        why = page.locator('.why').first
        expect(why).to_contain_text(first['sourceReason'])
        expect(why).to_contain_text(f"Место фильма · {first['sourceRank']}")
        expect(why).to_contain_text(f"Место среди сцен фильма · {first['sceneRank']}")
        checks.append('live reaction, stale-count notice and personalized source and clip ranks')

    # A fixed response also covers new, empty, partial and older API versions.
    data = {**actual, 'clips': actual['clips'][:3]}
    data.pop('page')  # The legacy fixture has no continuation to request.
    top = data['clips'][0]
    top.update(sourceRank=2, sceneRank=1, sourceReason='Похож на фильм из ваших оценок.')
    f = dict(catalogSize=9742, eligible=9634, pool=611, ranked=100, sources=8, films=6, scenes=52,
             shortlist=6, finalists=18, selected=10, personalized=True,
             channels=[dict(id='popular', count=390), dict(id='ease', count=352),
                       dict(id='genre', count=230), dict(id='collaborative', count=0)])
    data['funnel'] = f
    page.route(first_page, lambda route: route.fulfill(json=data))

    def reload():
        page.reload()
        page.wait_for_selector('#feed[aria-busy=false]')

    reload()
    verify(f)
    expect(page.locator('#funnel-intro')).to_contain_text('ваши оценки')
    page.screenshot(path=out / 'feed-funnel.png')
    page.click('#channel-details summary')
    assert values('#channel-counts') == [390, 352, 230]
    page.click('#score-details summary')
    assert page.locator('#score-details b').all_inner_texts() == ['50%', '35%', '15%']
    page.screenshot(path=out / 'feed-funnel-open.png')
    expect(page.locator('#channel-counts')).to_contain_text('EASE')
    page.keyboard.press('Escape')
    expect(trigger).to_be_focused()
    page.locator('.explanation summary').first.click()
    why = page.locator('.why').first
    expect(why).to_contain_text(top['sourceReason'])
    expect(why).to_contain_text('Место фильма · 2')
    expect(why).to_contain_text('Место среди сцен фильма · 1')
    page.screenshot(path=out / 'feed-ranks.png')
    checks.append('personalization, real counts, overlapping channels, source and scene ranks, focus return')

    for width in [1440, 1024, 740, 696, 695, 560, 390, 360, 320]:
        page.set_viewport_size({'width': width, 'height': 844})
        assert page.evaluate("""() => {
            const why = document.querySelector('.explanation summary').getBoundingClientRect();
            const help = document.querySelector('.open-funnel:not(#empty-funnel)').getBoundingClientRect();
            return why.right <= help.left && help.right <= innerWidth;
        }"""), width
        trigger.click()
        if width == 390:
            page.screenshot(path=out / 'feed-funnel-mobile.png')
        page.click('#channel-details summary')
        assert panel.evaluate('(d) => d.scrollWidth <= d.clientWidth + 1'), width
        page.keyboard.press('Escape')
    checks.append('responsive trigger and scrollable breakdown, 320–1440 px')

    data['funnel'] = {**f, 'personalized':False, 'catalogSize':0}
    reload()
    verify(data['funnel'])
    expect(page.locator('#catalog-stage')).to_be_hidden()
    expect(page.locator('#funnel-intro')).to_contain_text('общую подборку')
    page.click('#close-funnel')
    data.pop('funnel')
    reload()
    trigger.click()
    expect(page.locator('.funnel-steps')).to_be_hidden()
    expect(page.locator('#funnel-intro')).to_contain_text('недоступны')
    page.click('#close-funnel')
    data['clips'] = []
    data['funnel'] = {**f, 'sources':0, 'films':0, 'scenes':0, 'shortlist':0, 'finalists':0, 'selected':0}
    reload()
    page.click('#empty-funnel')
    assert values('#clip-counts') == [0, 0, 0]
    expect(page.locator('#selection-note')).to_contain_text('нет подходящих сцен')
    checks.append('cold start, no MovieLens, no ranking metadata, empty mixed feed')
    page.goto(base + '/feed/?job=' + top['jobId'])
    page.wait_for_selector('.card')
    expect(page.locator('.open-funnel:visible')).to_have_count(0)
    checks.append('single-source feeds never show a mixed ranking funnel')
    assert not errors, errors
    browser.close()

(out / 'funnel.json').write_text(json.dumps(dict(checks=checks, errors=errors), ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
print('PASS', len(checks), checks)
