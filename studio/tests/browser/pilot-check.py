"""Synthetic checks only. Never publish these entries as participant observations."""
import csv
import io
import json
from pathlib import Path

from playwright.sync_api import sync_playwright

from common import arguments, launch

base, out = arguments()
FIXTURES = Path(__file__).resolve().parent / 'fixtures'


with sync_playwright() as p:
    b = launch(p)
    t = b.new_page(viewport={'width': 1270, 'height': 900})
    t.set_default_timeout(7000)
    errors = []
    t.on('pageerror', lambda e: errors.append(str(e)))
    t.on('request', lambda r: errors.append('network ' + r.url) if not (r.url.startswith(base + '/pilot.') or r.url.startswith('blob:')) else None)

    def shot(n):
        t.screenshot(path=str(out / ('pilot-' + n + '.png')), full_page=True)

    def fit():
        for width in [320, 375, 760, 768, 800, 950, 1270]:
            t.set_viewport_size({'width': width, 'height': 900})
            assert t.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
            if width == 375:
                shot('m-' + t.evaluate('session?.step || "intro"'))

    def choose(name, value):
        t.select_option('[data-key="' + name + '"]', value)

    def download(id):
        with t.expect_download() as d:
            t.click('#' + id)
        return Path(d.value.path()).read_text(encoding='utf-8')
    t.goto(base + '/pilot.html')
    assert t.is_disabled('#prepare')
    assert t.evaluate('sessionStorage.length') == 0
    shot('intro')
    fit()

    def begin():
        t.check('#consent')
        t.click('#prepare')
        assert t.is_disabled('#stop')
        t.click('#toggle')
    begin()
    fit()
    t.wait_for_timeout(1300)
    assert t.inner_text('#time') != '00:00'
    t.click('#toggle')
    stamp = t.inner_text('#time')
    t.reload()
    t.wait_for_timeout(1120)
    assert t.inner_text('#time') == stamp
    assert t.inner_text('#toggle') == 'Продолжить'
    t.click('#toggle')
    t.click('#hint')
    t.fill('#help', 'TEST "quotes", note\nline two')
    t.fill('[data-key=where_stuck]:visible', '=formula')
    t.click('#stop')
    assert t.input_value('#assisted') == 'yes'
    assert t.is_disabled('#lockEditor')
    text = (FIXTURES / 'selection.csv').read_text(encoding='utf-8')

    def upload(value):
        t.set_input_files('#file', {'name': 'test.csv', 'mimeType': 'text/csv', 'buffer': value.encode()})
        t.locator('#verdict:not(:empty)').wait_for()
    for bad in [text.replace('c12', 'c7'), text.replace('55.000', '30.000').replace('60.000', '35.000'), text.replace('60.000', '60.100'), text.replace('35.000', '15.000'), text.replace('clip_id', 'bad'), text.replace('71', '101'), text.replace('71', ''), text.replace('c01', ''), text.replace('0.000', 'NaN'), text + '\ninvalid', text[:42], text[3:], '', 'x' * 17000]:
        upload(bad)
        assert not t.is_visible('#clipTable'), (t.inner_text('#verdict'), bad)
    upload('\ufeff' + text.replace('\n', '\r\n'))
    t.locator('#clipTable').wait_for()
    assert t.locator('#rows tr').count() == 3
    fit()
    for k in ('automatic', 'played', 'matches'):
        choose(k, 'yes')
    assert 'с помощью' in t.inner_text('#outcome')
    t.reload()
    assert t.input_value('#help') == 'TEST "quotes", note\nline two'
    t.click('#lockEditor')
    fit()
    assert t.is_disabled('#beginViewer')
    exported = download('exportEditor')
    result = list(csv.DictReader(io.StringIO(exported)))
    assert list(result[0]) == (FIXTURES / 'observations.csv').read_text(encoding='utf-8').strip().split(',')
    assert len(result) == 1 and result[0]['completed_without_help'] == 'no' and (result[0]['valid_csv'] == 'yes')
    assert result[0]['where_stuck'] == "'=formula" and result[0]['help_given'] == 'TEST "quotes", note\nline two'
    before = json.loads(download('exportJson'))
    assert before['viewer'] is None
    t.check('#viewerConsent')
    t.click('#beginViewer')
    fit()
    t.click('#finishViewer')
    assert 'статус' in t.inner_text('#viewerStatus')
    for n, status in enumerate(['Самостоятельно', 'С помощью', 'Остановился', 'Пропущено']):
        choose('task' + str(n) + 'status', status)
    t.fill('[data-key=task1expected]', 'synthetic')
    final = json.loads(download('finishViewer'))
    assert before['editor'] == final['editor'] and final['viewer']['tasks'][1]['expected'] == 'synthetic'
    assert final['viewer']['ended_at']
    t.reload()
    assert download('exportEditor') == exported

    def reset():
        t.click('#reset')
        t.click('#erase')
        assert t.evaluate('sessionStorage.length') == 0
        assert t.is_disabled('#prepare')
        assert 'synthetic' not in t.inner_text('body')
    reset()
    begin()
    t.click('#stop')
    t.click('#noFile')
    for k in ('automatic', 'played', 'matches'):
        choose(k, 'unknown')
    choose('assisted', 'no')
    t.click('#lockEditor')
    assert json.loads(download('exportJson'))['editor']['record']['completed_without_help'] == 'no'
    t.click('#skipViewer')
    reset()
    begin()
    t.click('#stop')
    shot('review')
    upload(text)
    for k in ('automatic', 'played', 'matches'):
        choose(k, 'yes')
    choose('assisted', 'no')
    t.click('#lockEditor')
    assert json.loads(download('exportJson'))['editor']['record']['completed_without_help'] == 'yes'
    reset()
    assert not errors, errors
    b.close()
    print('Pilot checks passed: consent gates, timer and refresh, 14 bad files + UTF-8 BOM, exact CSV header, escaped cells, isolation, viewer, reset, assisted/abandoned/independent attempts, no network requests from form, 320–1270px.')
(out / 'pilot-tests.json').write_text(json.dumps({'checks': ['consent gates', 'timer and refresh', '14 invalid files', 'valid BOM file', 'CSV schema and escaping', 'independent viewer task', 'reset and consent withdrawal', 'assisted, abandoned and independent scenarios', 'no external network requests', 'mobile and desktop']}, indent=2), encoding='utf-8')
