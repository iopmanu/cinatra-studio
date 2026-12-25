"""Browse a film or continue a failed title query with the same scene description."""
import json
from pathlib import Path
from urllib.parse import urlsplit

from common import arguments, artwork, catalog_size, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Requires the expanded catalog, public search and an isolated studio")
errors = []
term = "Погоня за Пингвином"


def local(route):
    if route.request.url.startswith(base + "/"):
        if route.request.method == "GET" and "/find.html" in route.request.url:
            assert route.request.url == base + "/find.html?scope=cinema"
        route.continue_()
    else:
        if not artwork(route.request):
            errors.append("Unexpected external request")
        route.abort()


with sync_playwright() as pw:
    browser = launch(pw)
    ctx = browser.new_context(viewport={"width": 1360, "height": 830}, reduced_motion="reduce")
    ctx.route("**/*", local)
    ctx.set_default_timeout(18000)
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))

    def fit(stage):
        for width in (1440, 1131, 1120, 1001, 930, 821, 820, 741, 641, 540, 501, 480, 390, 360, 320):
            page.set_viewport_size({"width": width, "height": 870})
            page.wait_for_timeout(60)
            over = page.evaluate("""() => [...document.querySelectorAll(
                'html, .global-row, .destinations, .formats, .formats button, .context, #movie, #details[open], #empty'
            )].filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1)
            .map(el=>[el.id||el.className,el.clientWidth,el.scrollWidth])""")
            if width in (320, 390, 821, 1360, 1440):
                page.screenshot(path=out / f"{stage}-{width}.png")
            assert not over, (stage, width, over)

    page.goto(base + "/movies/?official=1")
    expect(page.locator("#official")).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#allTotal")).to_have_text(f"{catalog_size():,}".replace(",", " "))
    references = json.loads((Path(__file__).resolve().parents[2] / "library/official-scenes.json").read_text())
    count = len({r["movieId"] for r in references})
    assert count >= 3284
    expect(page.locator("#officialTotal")).to_have_text(f"{count:,}".replace(",", " "))
    expect(page.locator("#onlyClips")).to_contain_text("В плеере")
    expect(page.locator("#official")).to_contain_text("У издателей")
    expect(page.locator("#findScene")).to_have_attribute("href", "/find.html?scope=cinema")
    expect(page.locator(".destinations").get_by_role("link", name="Лента")).to_have_attribute("href", "/feed/")
    fit("all")
    query = page.locator("#query")
    query.fill(term)
    query.press("Enter")
    expect(page.locator("#empty")).to_be_visible()
    inline = page.locator("#sceneMatches .scene-match").first
    expect(inline).to_contain_text(term)
    expect(inline).to_have_attribute("href", "/movies/?official=1&movie=268642&scene=iCB4fZN04zPi")
    go = page.locator("#findScene")
    expect(go).to_contain_text("Искать по смыслу")
    fit("title")
    with page.expect_response(base + "/api/search/directory") as response:
        go.click()
    assert response.value.ok and response.value.request.post_data_json["query"] == term
    assert page.url == base + "/find.html?scope=cinema"
    expect(page.locator("#description")).to_have_value(term)
    target = page.locator("#directory .release").first
    expect(target).to_contain_text(term)
    target.click()
    expect(page.locator("#details .official-release.matched")).to_contain_text(term)
    assert urlsplit(page.url).netloc == urlsplit(base).netloc
    page.goto(base + "/movies/")
    page.locator("#query").fill(term)
    page.locator("#query").press("Enter")
    inline.click()
    expect(page.locator("#details .official-release.matched")).to_contain_text(term)
    # Missing optional index should leave the film picker usable.
    ctx.route(base + "/api/search/directory", lambda r: r.fulfill(status=503, json={"error": "offline"}))
    with page.expect_response(base + "/api/search/directory"):
        page.goto(base + "/movies/?q=missingqueryexample")
    expect(page.locator("#sceneMatches")).to_be_hidden()
    expect(page.locator("#empty")).to_be_visible()
    page.locator("#resetSearch").click()
    expect(page.locator("#results .card-main").first).to_be_visible()
    assert not errors, errors
    ctx.close()
    browser.close()
print("PASS source formats, query handoff, matched release, layout and publisher isolation")
