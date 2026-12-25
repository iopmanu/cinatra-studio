"""Search public scenes, paginate, open one exact result and reject it across tabs."""

from urllib.parse import parse_qs, urlsplit

from common import arguments, artwork, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test server with the directory and both encoders")
errors, offsite = [], []
route = base + "/api/search/directory"
path = base + "/find.html?scope=cinema"


def local(request):
    if request.request.url.startswith(base + "/"):
        request.continue_()
    else:
        offsite.append(urlsplit(request.request.url).netloc)
        if not artwork(request.request):
            errors.append("Unexpected external resource")
        request.abort()


def ready(page):
    expect(page.locator("#directory")).to_have_attribute("aria-busy", "false", timeout=24000)
    assert page.url == path
    assert not page.evaluate("document.documentElement.scrollWidth>innerWidth")


def enter(page, value):
    query = page.locator("#description")
    query.fill(value)
    with page.expect_response(route) as result:
        query.press("Enter")
    ready(page)
    assert result.value.ok, result.value.status
    return result.value.json()


def pager(page):
    cards = page.locator("#directory .release")
    links = cards.evaluate_all("els=>els.map(e=>e.href)")
    assert len(links) == len(set(links))
    return [parse_qs(urlsplit(link).query) for link in links]


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 1366, "height": 850}, reduced_motion="reduce")
    ctx.set_default_timeout(22000)
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto(base + "/feed/cinema.html")
    # The previous page can finish navigation before the deferred search
    # script has sent its first query. Check the actual initial response.
    page.locator("#findScenes").click()
    expect(page.locator("#all")).to_have_attribute("aria-pressed", "true")
    with page.expect_response(route) as initial:
        page.locator("#cinema").click()
    assert initial.value.ok
    ready(page)
    expect(page.locator("#cinema")).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#description")).to_have_value("Матрица")
    first = pager(page)
    assert len(first) == 8 and first[0]["movie"] == ["2571"], first
    assert [r["scene"][0] for r in first] == [
        r["scene"]["videoId"] for r in initial.value.json()["items"]
    ]
    for width in [1366, 1024, 960, 911, 720, 391, 320]:
        page.set_viewport_size({"width": width, "height": 840})
        ready(page)
        if width in (1366, 391):
            page.screenshot(path=out / f"cinema-{width}.png")
    page.locator("#literal").check()
    ready(page)
    assert not page.locator(".basis:not(.exact)").count()
    page.locator("#moreScenes").click()
    ready(page)
    second = pager(page)
    assert len(second) > 8 and first[:8] == second[:8]
    page.locator("#library").click()
    ready(page)
    groups = [m["movie"][0] for m in pager(page)]
    assert "2571" in groups and len(groups) == len(set(groups))
    page.locator("#sources").click()
    ready(page)
    target = enter(page, "Матрица таблетка")
    assert target["items"][0]["scene"]["videoId"] == "ky7ksownEEE"
    assert not target["dense"]
    assert not enter(page, "бессмысленныйнаномагнит")["items"]
    expect(page.locator("#empty")).to_be_visible()
    page.locator("#literal").uncheck()
    ready(page)
    semantic = enter(page, "Космический сигнал")
    assert semantic["dense"] and "Контакт" in semantic["items"][0]["title"]
    assert not semantic["items"][0]["literal"]
    expect(page.locator("#directory .release").first).to_contain_text("По смыслу")
    english = enter(page, "The Red Pill or The Blue Pill")
    assert english["items"][0]["scene"]["videoId"] == "ky7ksownEEE"
    assert english["items"][0]["literal"]
    # The search view itself never contacts an external thumbnail/video service.
    before = len(offsite)
    page.reload()
    ready(page)
    enter(page, "Красная таблетка")
    assert before == len(offsite)
    page.locator("#directory .release").first.click()
    link = page.locator("#details .official-release.matched")
    expect(link).to_have_attribute("href", "https://www.youtube.com/watch?v=ky7ksownEEE")
    expect(link).to_be_focused()
    expect(link).to_be_in_viewport()
    assert "scene=ky7ksownEEE" in page.url
    page.screenshot(path=out / "scene.png")
    page.reload()
    expect(link).to_be_focused()
    page.goto(base + "/movies/?official=1&movie=2571&scene=aaaaaaaaaaa")
    expect(page.locator("#details .official-release").first).to_be_visible()
    expect(link).to_have_count(0)
    assert "scene=" not in page.url
    other = ctx.new_page()
    other.on("pageerror", lambda err: errors.append(str(err)))
    other.goto(path)
    ready(other)
    other.locator("#literal").check()
    ready(other)
    assert pager(other)[0]["movie"] == ["2571"]
    with other.expect_response(route) as refreshed:
        page.locator("#details .ratings .negative").click()
        other.bring_to_front()
    assert refreshed.value.ok
    ready(other)
    assert all(r["movie"] != ["2571"] for r in pager(other))
    # A failed directory must leave the independent studio search usable.
    other.route(route, lambda r: r.fulfill(status=503, json={"error": "Временно недоступно"}))
    other.locator("#again").click() if other.locator("#again").is_visible() else other.locator(
        "#cinema"
    ).click()
    expect(other.locator("#reason")).to_contain_text("Временно недоступно")
    other.locator("#local").click()
    expect(other.locator("#results article")).to_have_count(18)
    assert not errors, errors
    browser.close()
