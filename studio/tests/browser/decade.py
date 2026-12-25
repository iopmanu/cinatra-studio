"""Separate similarity, period discovery and verified direct scenes at three widths."""
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
if urlsplit(base).port not in range(3301, 3500):
    raise SystemExit("Use a disposable full instance")
errors = []


def local(route):
    url = route.request.url
    if url.startswith(base + "/"):
        route.continue_()
        return
    if urlsplit(url).hostname != "i.ytimg.com" or route.request.resource_type != "image":
        errors.append("Unexpected outbound request")
    route.abort()


def exercise(browser, width):
    ctx = browser.new_context(viewport={"width": width, "height": 870}, reduced_motion="reduce")
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(12000)
    find = page.locator
    path = base + "/api/movies/173879/alternatives"
    with page.expect_response(path) as result:
        page.goto(base + "/movies/?movie=173879")
    body = result.value.json()
    assert body["items"] == [] and body["period"]["since"] == 2010
    rows = body["period"]["items"]
    assert len({m["id"] for m in rows}) == 3
    assert all(2010 <= m["year"] <= 2019 and m["officialCount"] > 0 for m in rows)
    expect(find(".other-scenes h3")).to_have_text("Сцены из фильмов 2010–2019 годов")
    expect(find(".other-scenes .alternative")).to_have_count(3)
    assert find("#details, .other-scenes, .period-link").evaluate_all(
        "els => els.length === 3 && els.every(e => e.scrollWidth <= e.clientWidth + 1)"
    )
    page.screenshot(path=out / f"decade-{width}.png")
    link = find(".alternative button").first
    link.press("Enter")
    expect(find(".official-list")).to_be_visible()
    find("#backToMovie").click()
    expect(link).to_be_focused()
    find(".period-link").click()
    expect(find("#years")).to_have_value("2010:2019")
    expect(find("#official")).to_have_attribute("aria-pressed", "true")
    assert parse_qs(urlsplit(page.url).query) == {
        "official": ["1"], "since": ["2010"], "until": ["2019"]
    }
    page.goto(base + "/movies/?movie=123619")
    expect(find(".other-scenes h3")).to_have_text("Другие фильмы со сценами")
    expect(find(".other-scenes .alternative")).to_have_count(3)
    expect(find(".period-link")).to_have_attribute("href", "/movies/?official=1")
    page.screenshot(path=out / f"wider-{width}.png")
    page.goto(base + "/movies/?movie=254726&official=1&scene=7jB5gCD5kjU")
    releases = find("#details .official-release")
    expect(releases).to_have_count(13)
    expect(find("#details .official-release.matched")).to_contain_text("песчаного червя")
    # The links to other films are internal. The 13 actual releases must
    # still point only to the publisher, one per exact scene.
    urls = releases.evaluate_all("links => links.map(a => a.href)")
    assert len(set(urls)) == 13 and all(h.startswith("https://www.youtube.com/watch?v=") for h in urls)
    related = find(".official-list a.related-scenes").evaluate_all("links => links.map(a => a.href)")
    assert all(h in {base + "/find.html?scope=cinema&reference=" + u.split("?v=")[1] for u in urls}
               for h in related)
    assert find(".official-list a").count() == len(urls) + len(related)
    assert not find(".missing-clips, video, iframe").count()
    page.screenshot(path=out / f"release-{width}.png")
    assert not ctx.request.get(base + "/api/movies?limit=1").json()["profile"]
    assert not errors, errors
    ctx.close()


with sync_playwright() as p:
    browser = launch(p)
    for width in (1340, 390, 320):
        exercise(browser, width)
    browser.close()
print("PASS decade and release, desktop and mobile, no external playback, no vote")
