"""Inspect current, aliased and unverified display votes. Requires display-32m.csv."""

from urllib.parse import urlsplit

from common import arguments, artwork, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a disposable instance with the expanded catalogue and public ratings")
errors = []


def local(route):
    if route.request.url.startswith(base + "/"):
        return route.continue_()
    if not artwork(route.request):
        errors.append("Unexpected remote request")
    route.abort()


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(12000)
    for film, votes in (("207313", "10 740"), ("356", "100 296"), ("144426", "848"), ("60674", None)):
        page.goto(base + "/movies/?official=1&movie=" + film)
        source = page.locator("#details[open] #movie .source", has_text="MovieLens")
        expect(source).to_be_visible()
        text = " ".join(source.text_content().split())
        assert ("MovieLens 32M" in text) == bool(votes), text
        if votes:
            assert votes + " оцен" in text, text
        assert ("Оценки по ID 5264" in text) == (film == "144426"), text
        if film == "207313":
            assert "4,04 из 5" in text
            expect(page.locator(".official-release")).to_have_count(13)
            page.screenshot(path=out / "votes.png", animations="disabled")
        assert page.locator("#details").evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    page.goto(base + "/feed/cinema.html")
    expect(page.locator("#current .reason")).to_contain_text("на TMDB")
    assert "MovieLens" not in page.locator("#current").inner_text()
    # The first positions are release-aware. Check the legacy source on a
    # title that actually collects MovieLens votes.
    page.locator('#grid [data-movie="356"]').click()
    expect(page.locator("#current .reason")).to_contain_text("MovieLens 32M")
    for width in [320, 393, 730, 1280]:
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    ctx.close()
    browser.close()
assert not errors, errors
print("PASS display totals, edition, fallback and external release identity")
