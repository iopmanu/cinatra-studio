import csv
import json
import subprocess

from playwright.sync_api import sync_playwright

from common import arguments, launch

base, out = arguments()
checks = []

def check(msg, condition):
    assert condition, msg
    print('PASS', msg, flush=True)
    checks.append(msg)


with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={'width': 1366, 'height': 768})
    page.set_default_timeout(10000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def wait_until(code):
        for _ in range(200):
            if page.evaluate(code):
                return
            page.wait_for_timeout(50)
        raise AssertionError(code)

    def value(selector):
        return page.locator(selector).input_value()

    def ids():
        return page.locator('#cutList li').evaluate_all('(rows)=>rows.map(row=>row.dataset.id)')

    def download(button, name):
        with page.expect_download() as d:
            page.click(button)
        path = out / ('edits-' + name)
        d.value.save_as(path)
        return path

    def close(selector):
        page.keyboard.press('Escape')
        page.wait_for_selector(selector, state='hidden')

    def type_field(field, value):
        page.fill(field, str(value))
        page.press(field, 'Enter')

    def screenshot(name):
        page.screenshot(path=out / ('edits-' + name + '.png'))
    page.goto(base + '/?job=demo')
    page.wait_for_selector('.mark')
    check('Composer disabled until a selection exists', page.is_disabled('#composePromo'))
    for id in ('c12', 'c07', 'c01'):
        page.click('.mark[data-id=' + id + ']')
    page.click('#composePromo')
    page.wait_for_selector('#promo[open]')
    check('Default chronological order', ids() == ['c01', 'c07', 'c12'])
    check('Arrow limits', page.locator('.cut-up').first.is_disabled() and page.locator('.cut-down').last.is_disabled())
    for _ in range(2):
        page.click('#cutList [data-id=c12] .cut-up')
    check('Moving a scene selects it', ids() == ['c12', 'c01', 'c07'] and value('#cutIn') == '55.000')
    page.press('#startHandle', 'ArrowRight')
    check('Keyboard trim in steps of 0.1 s', value('#cutIn') == '55.100')
    page.press('#startHandle', 'Shift+ArrowRight')
    check('Shift with arrow adjusts 1 ms', value('#cutIn') == '55.101')
    type_field('#cutOut', '54')
    check('Enforce half-second minimum and explain it', value('#cutOut') == '55.601' and page.is_visible('#cutWarning'))
    page.click('#resetCut')
    check('Restore only the source bounds', ids()[0] == 'c12' and value('#cutOut') == '60.000')
    rect = page.locator('#startHandle').bounding_box()
    page.mouse.move(rect['x'] + 9, rect['y'] + rect['height'] / 2)
    page.mouse.down()
    page.mouse.move(rect['x'] + rect['width'] / 3, rect['y'] + rect['height'] / 2, steps=5)
    page.mouse.up()
    check('Drag a handle', 56 < float(value('#cutIn')) < 57)
    for id, start, end in [('c12', '55,5', 58.5), ('c01', 1, 4), ('c07', 30.25, 34.25)]:
        page.click('#cutList [data-id=' + id + '] .cut-select')
        type_field('#cutIn', start)
        type_field('#cutOut', end)
    check('Montage duration', page.inner_text('#promoDuration') == '00:10.000')
    page.click('#cutList [data-id=c12] .cut-select')
    wait_until('document.getElementById("promoVideo").readyState>=2')
    screenshot('promo-desktop')
    for width, height in [(1440, 1000), (1366, 768), (1280, 720), (1024, 768), (890, 620), (840, 1024), (760, 730), (412, 848), (390, 844), (375, 812), (360, 780), (320, 738)]:
        page.set_viewport_size({'width': width, 'height': height})
        assert page.evaluate("document.body.scrollWidth<=window.innerWidth && ['promo','cutList','promoBottom'].every(id=>{const e=document.getElementById(id);return e.clientWidth===e.scrollWidth})"), width
        if width == 390:
            screenshot('promo-mobile')
    check('No horizontal overflow at twelve viewport sizes', True)
    page.set_viewport_size({'width': 1366, 'height': 768})
    page.click('#playPromo')
    wait_until('document.getElementById("promoVideo").currentTime>.75')
    page.click('#playPromo')
    check('Pause at the trimmed start', page.evaluate("document.getElementById('promoVideo').paused"))
    page.click('#playPromo')
    for id in ('c01', 'c07'):
        page.wait_for_selector('#cutList [data-id=' + id + '] [aria-current=true]')
    wait_until('document.getElementById("promoTime").textContent===\'00:10.000\' && document.getElementById("promoVideo").paused')
    check('Sequential playback stops at final trim', True)
    saved = download('#promoCsv', 'promo.csv')
    with saved.open() as f:
        rows = list(csv.DictReader(f))
    check('Montage CSV has edited order and exact source times', [(r['clip_id'], r['start_sec'], r['end_sec']) for r in rows] == [('c12', '55.500', '58.500'), ('c01', '1.000', '4.000'), ('c07', '30.250', '34.250')])
    close('#promo')
    original = download('#save', 'original.csv')
    with original.open() as f:
        rows = list(csv.DictReader(f))
    check('Quick CSV keeps chronological source bounds', [(r['clip_id'], r['start_sec'], r['end_sec']) for r in rows] == [('c01', '0.000', '5.000'), ('c07', '30.000', '35.000'), ('c12', '55.000', '60.000')])
    close('#exported')
    page.click('#filmStrip [data-id=sintel]')
    page.wait_for_selector('#filmStrip [data-id=sintel][aria-pressed=true]')
    check('Independent drafts per movie', page.is_disabled('#composePromo'))
    page.reload()
    page.wait_for_selector('.mark')
    page.click('#filmStrip [data-id=demo]')
    page.wait_for_selector('#filmStrip [data-id=demo][aria-pressed=true]')
    page.click('#composePromo')
    check('Reopen trimmed draft after reload', ids() == ['c12', 'c01', 'c07'] and page.inner_text('#promoDuration') == '00:10.000')
    route = '**/api/jobs/demo/promo'
    page.route(route, lambda r: r.fulfill(status=503, json={'error': 'Тестовая ошибка'}), times=1)
    page.click('#promoDownload')
    page.wait_for_selector('#promoStatus.error')
    check('Recover from render failure with all edits', page.inner_text('#promoStatus') == 'Тестовая ошибка' and ids()[0] == 'c12')
    with page.expect_request(route) as request:
        page.click('#promoDownload')
    page.wait_for_selector('#promoReady[open]', timeout=90000)
    check('Render request uses clip-relative milliseconds', request.value.post_data_json == {'cuts': [{'id': 'c12', 'inMs': 500, 'outMs': 3500}, {'id': 'c01', 'inMs': 1000, 'outMs': 4000}, {'id': 'c07', 'inMs': 250, 'outMs': 4250}]})
    wait_until("document.getElementById('resultVideo').readyState>=2")
    check('Ready MP4 can play in browser', abs(page.evaluate("document.getElementById('resultVideo').duration") - 10) < 0.05)
    screenshot('ready')
    page.set_viewport_size({'width': 375, 'height': 812})
    screenshot('ready-mobile')
    result = download('#getPromo', 'promo.mp4')
    media = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-of', 'json', '-show_streams', str(result)]))
    check('Downloaded MP4 has 240 H.264 frames and audio', any((r.get('nb_frames') == '240' and r.get('codec_name') == 'h264' for r in media['streams'])) and any((r.get('codec_name') == 'aac' for r in media['streams'])))
    close('#promoReady')
    page.click('#resetPromo')
    page.click('#accept')
    check('Reset discards the stale render and reverts all edits', ids() == ['c01', 'c07', 'c12'] and page.inner_text('#promoDuration') == '00:15.000' and (not page.get_attribute('#getPromo', 'href')))
    close('#promo')
    page.click('#clear')
    check('Selection and edit drafts cleared', page.is_disabled('#composePromo') and page.evaluate("!sessionStorage.getItem('promo/demo')"))
    page.goto(base + '/?training=1')
    page.wait_for_selector('.mark')
    check('No server export in training mode', not page.is_visible('#composePromo'))
    check('No script errors', not errors)
    browser.close()
    (out / 'edits-report.json').write_text(json.dumps({'checks': checks}, indent=2) + '\n', encoding='utf-8')
