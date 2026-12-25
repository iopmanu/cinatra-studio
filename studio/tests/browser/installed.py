"""Exercise a shared link and counter breakdown with small, 25M and 32M catalogues."""

from urllib.parse import urlencode, urlsplit

from common import arguments, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test instance with the full release directory and scene search")
errors = []
phrase = "Пончик внутри пончика"
film = "207313"
ref = "LIBnXMvwGS_7"
path = f"/movies/?official=1&movie={film}&scene={ref}"


def local(route):
    if route.request.url.startswith(base + "/"):
        return route.continue_()
    if urlsplit(route.request.url).hostname != "i.ytimg.com" or route.request.resource_type != "image":
        errors.append("Unexpected external request")
    route.abort()


def verify_gallery(publisher_only):
    expect(page.locator("#details[open] #detailsTitle")).to_have_text("Достать ножи")
    expect(page.locator("#movie .official-release")).to_have_count(13)
    matched = page.locator("#movie .official-release.matched")
    expect(matched).to_have_attribute("aria-current", "true")
    assert matched.get_attribute("href").endswith("/videos/" + ref)
    if publisher_only:
        expect(page.locator("#movie .source")).to_contain_text("нет в подключённом каталоге")
        expect(page.locator("#findSimilar,#movie .rating,#movie .bookmark")).to_have_count(0)
    else:
        expect(page.locator("#findSimilar")).to_be_visible()


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.set_default_timeout(12000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    ordinary = ctx.request.get(base + "/api/movies/saved?ids=" + film).json()
    publisher_only = not ordinary["items"]
    page.goto(base + "/feed/cinema.html")
    expect(page.locator("#available")).to_be_visible()
    page.click("#available")
    lines = page.locator("#accounting dd")
    expect(lines).to_have_count(6)
    values = [int("".join(text.split()).replace("−", "-")) for text in lines.all_text_contents()]
    assert values[0] + values[1] == values[2] and sum(values[2:-1]) == values[-1]
    for width in [320, 375, 760, 1280]:
        page.set_viewport_size({"width": width, "height": 866})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        assert page.locator("#why-count").evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        if width in (375, 1280):
            page.screenshot(path=out / f"breakdown-{width}.png", animations="disabled")
    page.set_viewport_size({"width": 390, "height": 844})
    if values[0] == 9741:
        page.check("#recent")
        expect(page.locator("#status")).to_contain_text("нет фильмов со ссылками с 2020 года")
        expect(page.locator("#extra a")).to_be_visible()
    page.goto(base + "/find.html?scope=cinema#" + urlencode({"q": phrase}))
    result = page.locator(".release").first
    expect(result).to_contain_text(phrase)
    if publisher_only:
        expect(result).to_contain_text("Открыть на Rotten Tomatoes")
        assert (
            result.get_attribute("href") == "https://www.rottentomatoes.com/m/knives_out/videos/" + ref
        )
        assert result.get_attribute("target") == "_blank"
        assert {"noopener", "noreferrer"} <= set(result.get_attribute("rel").split())
    else:
        assert result.get_attribute("href") == path
    with page.expect_response(base + "/api/search/directory"):
        page.click("#library")
    expect(result).to_have_attribute("href", path)
    result.click()
    verify_gallery(publisher_only)
    page.screenshot(path=out / "linked-release.png", animations="disabled")
    page.goto(base + "/movies/?" + urlencode({"q": phrase}))
    inline = page.locator("#sceneMatches .scene-match").first
    expect(inline).to_have_attribute("href", path)
    inline.click()
    verify_gallery(publisher_only)
    assert ctx.request.get(base + "/api/movies/saved?ids=" + film).json() == ordinary
    ctx.close()
    browser.close()
assert not errors, errors
print("PASS counts and linked scenes", values, "publisher only", publisher_only)
