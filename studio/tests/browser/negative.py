"""Catalogue rejection, refresh and undo across recommendation surfaces in one test profile."""

from urllib.parse import urlsplit

from common import arguments, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test instance with the full demo")
errors = []


def local(route):
    if route.request.url.startswith(base + "/"):
        route.continue_()
    else:
        if (
            urlsplit(route.request.url).hostname != "i.ytimg.com"
            or route.request.resource_type != "image"
        ):
            errors.append("Unexpected external request")
        route.abort()


def reject(page, mid):
    page.goto(base + "/movies/?movie=" + mid)
    rating = page.locator("#details .ratings .negative")
    expect(rating).to_have_attribute("aria-pressed", "false")
    with page.expect_response(base + "/api/movies/signals") as vote:
        rating.click()
    assert vote.value.ok
    expect(page.locator("#toast")).to_contain_text("7 дней")


def visible(req, suffix):
    r = req.get(base + "/api/" + suffix)
    assert r.ok, r.status
    return r.json()


def movies(page, mid):
    return page.locator(f'[data-movie="{mid}"]')


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
    ctx.route("**/*", local)
    ctx.set_default_timeout(15000)
    viewer, catalog = ctx.new_page(), ctx.new_page()
    for tab in [viewer, catalog]:
        tab.on("pageerror", lambda error: errors.append(str(error)))
    req = ctx.request
    viewer.goto(base + "/feed/cinema.html")
    current = viewer.locator("#current[data-movie]")
    expect(current).to_be_visible()
    target = current.get_attribute("data-movie")
    control = browser.new_context()
    # Check that the veto crosses tabs automatically, without a refresh click.
    with viewer.expect_response(base + "/api/feed/cinema?limit=9") as next_page:
        reject(catalog, target)
        viewer.bring_to_front()
    assert next_page.value.ok
    expect(movies(viewer, target)).to_have_count(0)
    assert next_page.value.json()["scope"]["hidden"] == 1
    viewer.reload()
    expect(current).to_be_visible()
    expect(movies(viewer, target)).to_have_count(0)
    assert visible(control.request, "feed/cinema?limit=9")["items"][0]["id"] == target
    # A stale button cannot erase a newer explicit rating.
    key = "movie:" + target
    assert req.post(base + "/api/feed/restore", data={"filmKey": key}).status == 409
    viewer.locator("#hidden").click()
    undo = viewer.locator("#shelf").get_by_text("Снять «Не моё»")
    expect(undo).to_be_visible()
    viewer.screenshot(path=out / "cinema-veto.png", animations="disabled")
    with viewer.expect_response(base + "/api/feed/restore") as restored:
        undo.click()
    assert restored.value.ok
    assert visible(req, "feed/cinema?limit=9")["scope"]["hidden"] == 0
    control.close()

    viewer.goto(base + "/feed/")
    card = viewer.locator('#feed .card[data-film^="movie:"]').first
    expect(card).to_be_attached()
    film = card.get_attribute("data-film")
    clip = viewer.locator(f'#feed .card[data-film="{film}"]')
    with viewer.expect_response(base + "/api/feed?limit=12") as reload:
        reject(catalog, film.split(":")[1])
        viewer.bring_to_front()
    assert reload.value.ok
    expect(viewer.locator("#feed")).to_have_attribute("aria-busy", "false")
    expect(clip).to_have_count(0)
    assert all(row["filmKey"] != film for row in visible(req, "feed")["clips"])
    viewer.reload()
    expect(viewer.locator("#feed")).to_have_attribute("aria-busy", "false")
    expect(clip).to_have_count(0)
    viewer.locator("#history").click()
    undo = viewer.locator(f'#hidden-list [data-film="{film}"] button')
    expect(undo).to_have_text("Снять «Не моё»")
    viewer.screenshot(path=out / "feed-veto.png", animations="disabled")
    with viewer.expect_response(base + "/api/feed/restore") as restored:
        undo.click()
    assert restored.value.ok
    assert any(row["filmKey"] == film for row in visible(req, "feed")["clips"])
    expect(clip.first).to_be_attached(timeout=20000)
    assert not errors, errors
    browser.close()
    print("PASS two tabs, two profiles, catalogue veto, stale undo, reload + restoration")
