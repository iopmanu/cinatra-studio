"""Period selection and pagination on an expanded MovieLens test instance."""

import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()


def check(browser, width):
    context = browser.new_context(viewport={"width": width, "height": 880}, reduced_motion="reduce")
    page = context.new_page()
    context.route(
        "**/*",
        lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort(),
    )
    page.set_default_timeout(15000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    find = page.locator
    cards = find("#results .card")

    def ready():
        expect(find("#results")).to_have_attribute("aria-busy", "false")
        expect(find("#error")).to_be_hidden()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth+1")

    def results(since, until):
        ready()
        expect(cards.first).to_be_visible()
        for line in find("#results .card .meta").all_inner_texts():
            assert since <= int(line[:4]) <= until, line
        ids = cards.evaluate_all("nodes => nodes.map(el => el.dataset.id)")
        assert len(ids) == len(set(ids))
        return ids

    page.goto(base + "/movies/?since=2020")
    head = results(2020, 9999)
    assert len(head) == 24
    expect(find("#years")).to_have_value("2020:")
    expect(find("#allFilms")).to_have_attribute("aria-pressed", "true")
    expect(find("#filmScope")).to_contain_text("2020")
    expect(find("#feature")).to_be_hidden()
    page.screenshot(path=out / f"period-{width}.png")
    find("#more").click()
    tail = results(2020, 9999)
    assert len(tail) == 48 and tail[:24] == head
    find("#years").select_option("2023:2023")
    results(2023, 2023)
    find("#genres select").select_option("Drama")
    results(2023, 2023)
    assert all("Драма" in text for text in find("#results .card .meta").all_inner_texts())
    page.reload()
    results(2023, 2023)
    expect(find("#years")).to_have_value("2023:2023")
    query = parse_qs(urlsplit(page.url).query)
    assert query == {"since": ["2023"], "until": ["2023"], "genre": ["Drama"]}
    find("#onlyClips").click()
    ready()
    expect(find("#empty")).to_be_visible()
    find("#allSources").click()
    results(2023, 2023)
    assert parse_qs(urlsplit(page.url).query) == query
    find("#filmScope button").click()
    ready()
    expect(find("#filmScope")).to_be_hidden()
    expect(find("#years")).to_have_value("")
    find("#years").select_option("2010:2019")
    results(2010, 2019)
    find("#official").click()
    results(2010, 2019)
    expect(find("#official")).to_have_attribute("aria-pressed", "true")
    find("#allFilms").click()
    results(2010, 2019)
    expect(find("#allFilms")).to_have_attribute("aria-pressed", "true")
    assert "official=" not in page.url
    page.goto(base + "/movies/?since=1997&until=1998")
    results(1997, 1998)
    expect(find("#period span")).to_have_text("1997–1998")
    find("#plain").click()
    results(1997, 1998)
    assert "mode=popular" in page.url
    assert not errors, errors
    context.close()


with sync_playwright() as p:
    browser = launch(p)
    for width in (1366, 320, 390, 820):
        check(browser, width)
    browser.close()
