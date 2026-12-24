"""Check official film links with no YouTube navigation or third-party network access."""
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
matrix = '/movies/?official=1&movie=2571'
scenes = base + '/api/movies/2571/clips'


def check(browser, width):
    context = browser.new_context(viewport={'width': width, 'height': 820}, reduced_motion='reduce')
    page = context.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('popup', lambda popup: errors.append('Unexpected tab: ' + popup.url))

    def offline(route):
        request = route.request
        if request.url.startswith(base + '/'):
            return route.continue_()
        # A blocked thumbnail must not prevent searching or reading a scene title.
        if request.resource_type != 'image' or urlsplit(request.url).hostname != 'i.ytimg.com':
            errors.append(f'Unexpected {request.resource_type}: {request.url}')
        route.abort()

    context.route('**/*', offline)
    page.add_init_script("""if (location.pathname === '/movies/') {
        window.playEvents = 0;
        document.addEventListener('play', () => window.playEvents++, true);
    }""")
    find = page.locator
    official, local = find('#official'), find('#onlyClips')
    cards = find('#results .card')
    links = find('#details .official-release')

    def ready(external=True):
        expect(find('#results')).to_have_attribute('aria-busy', 'false')
        expect(cards.first).to_be_visible()
        expect(official).to_have_attribute('aria-pressed', str(external).lower())
        expect(local).to_have_attribute('aria-pressed', str(not external).lower())
        params = parse_qs(urlsplit(page.url).query)
        active, inactive = ('official', 'onlyClips') if external else ('onlyClips', 'official')
        assert params.get(active) == ['1'] and inactive not in params, page.url
        expect(find('#results ' + ('.online-count' if external else '.has-clips'))).to_have_count(cards.count())
        if external:
            expect(find('#feature')).to_be_hidden()

    def snapshot(name):
        page.evaluate('document.fonts.ready')
        overflow = page.evaluate("""() => [...document.querySelectorAll(
            'html, #results, dialog[open], .official-list, .official-release'
        )].filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
          .map(e => [e.id || e.className, e.clientWidth, e.scrollWidth])""")
        assert not overflow, (width, overflow)
        page.screenshot(path=out / f'official-{name}-{width}.png', animations='disabled')

    def gallery(response):
        assert response.ok
        data = response.json()
        expected = data['official']
        assert data['movieId'] == '2571' and expected
        expect(find('#detailsTitle')).to_have_text('Матрица')
        expect(links).to_have_count(len(expected))
        expect(links.first).to_be_visible()
        assert parse_qs(urlsplit(page.url).query).get('movie') == ['2571']
        actual = links.evaluate_all(r"""rows => rows.map(a => ({
            href: a.href, target: a.target, rel: a.rel.split(/\s+/),
            title: a.querySelector('strong').textContent,
            source: a.querySelector('small').textContent
        }))""")
        assert len({a['href'] for a in actual}) == len(expected)
        for a, entry in zip(actual, expected):
            assert re.fullmatch(r'[A-Za-z0-9_-]{11}', entry['videoId'])
            assert a['href'] == 'https://www.youtube.com/watch?v=' + entry['videoId']
            assert a['target'] == '_blank' and {'noopener', 'noreferrer'} <= set(a['rel'])
            assert a['title'] == (entry.get('name') or entry.get('caption') or entry['title'])
            minutes, seconds = divmod(entry['seconds'], 60)
            assert f"{minutes:02}:{seconds:02}" in a['source']
            assert entry['studio'] in a['source'] and 'YouTube' in a['source']
        expect(find('iframe, embed, object, video[autoplay], audio[autoplay]')).to_have_count(0)
        expect(find('.official-list video, .official-list audio')).to_have_count(0)
        assert page.evaluate('window.playEvents') == 0
        assert not errors, errors

    try:
        page.goto(base + '/feed/')
        cinema = page.get_by_role('link', name=re.compile('^Кино'))
        expect(cinema).to_have_attribute('href', '/feed/cinema.html')
        expect(cinema).to_be_in_viewport()
        cinema.click()
        page.get_by_role('link', name='Найти фильм с официальными сценами').click()
        ready()
        snapshot('catalog')
        find('#query').fill('Матрица')
        find('#query').press('Enter')
        movie = find('#results .card[data-id="2571"]')
        expect(find('#title')).to_have_text('Результаты поиска')
        ready()
        assert parse_qs(urlsplit(page.url).query)['q'] == ['Матрица']
        expect(movie.locator('.online-count')).to_contain_text('YouTube')
        with page.expect_response(lambda r: r.url.split('?')[0] == scenes) as first:
            movie.locator('.card-main').click()
        gallery(first.value)
        with page.expect_response(lambda r: r.url.split('?')[0] == scenes) as direct:
            page.goto(base + matrix)
        gallery(direct.value)
        snapshot('matrix')
        page.keyboard.press('Escape')
        expect(find('#details')).to_be_hidden()
        ready()
        local.click()
        ready(False)
        expect(find('#feature')).to_be_visible()
        official.click()
        ready()
        assert not errors, errors
        print(f'{width}px: feed, official search, Matrix links, direct URL, local filter and back')
    finally:
        context.close()


with sync_playwright() as playwright:
    browser = launch(playwright)
    try:
        for width in (320, 1365):
            check(browser, width)
    finally:
        browser.close()
