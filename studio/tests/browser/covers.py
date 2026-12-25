"""Check ambiguous titles and the thumbnail fallback with no contact to third parties."""

from urllib.parse import urlencode, urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test instance with the full catalogue")
errors = []


def local(route):
    if route.request.url.startswith(base + "/"):
        return route.continue_()
    if urlsplit(route.request.url).hostname != "i.ytimg.com" or route.request.resource_type != "image":
        errors.append("Unexpected external request")
    route.abort()


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 375, "height": 812}, reduced_motion="reduce")
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(12000)
    page.goto(base + "/movies/?" + urlencode({"q": "Гордость (2014)"}))
    titles = page.locator(".card-main .original-name")
    expect(titles).to_have_count(2)
    assert set(titles.all_text_contents()) == {"Pride", "Theeb"}
    for name in titles.all_text_contents():
        card = page.get_by_role("button", name="Подробнее о фильме «Гордость» · " + name + " · 2014")
        expect(card).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    page.screenshot(path=out / "titles.png", animations="disabled")
    page.goto(base + "/movies/?" + urlencode({"q": "Spider-Man: Homecoming", "official": 1}))
    result = page.locator(".card-main").first
    expect(result.locator(".original-name")).to_have_text("Spider-Man: Homecoming")
    result.click()
    expect(page.locator("#movie .source", has_text="Spider-Man: Homecoming")).to_have_text("Spider-Man: Homecoming")
    ctx.close()
    # A local placeholder exercises a successful decode as well as the failed
    # image check in cinema.py. Neither pass fetches publisher content.
    ctx = browser.new_context()
    ctx.route("**/*", local)
    ctx.route(
        "https://i.ytimg.com/**",
        lambda route: route.fulfill(
            content_type="image/svg+xml",
            body='<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9"/></svg>',
        ),
    )
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(base + "/feed/cinema.html")
    expect(page.locator("#current .poster img")).to_be_visible()
    expect(page.locator("#current .art-note")).to_have_count(0)
    assert page.locator("#current .poster img").evaluate("img=>img.naturalWidth===16")
    expect(page.locator("video, audio, iframe, embed")).to_have_count(0)
    ctx.close()
    browser.close()

assert not errors, errors
print("PASS original titles, publisher names, successful thumbnail without remote requests")
