"""Two IDs, one title, one set of releases and one veto. Requires the expanded demo."""

from urllib.parse import urlsplit, urlencode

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
        if urlsplit(route.request.url).hostname != "i.ytimg.com" or route.request.resource_type != "image":
            errors.append("Unexpected external request")
        route.abort()


def get(api, path):
    response = api.get(base + "/api/" + path)
    assert response.ok, (path, response.status)
    return response.json()


def search(api, term, **extra):
    result = get(api, "movies?" + urlencode(dict(q=term, view="cards", **extra)))
    assert result["total"] == len(result["items"])
    return {item["id"] for item in result["items"]}


with sync_playwright() as pw:
    browser = launch(pw)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
    ctx.set_default_timeout(15000)
    ctx.route("**/*", local)
    control = browser.new_context()
    req = ctx.request
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    data = get(req, "movies?view=cards")
    assert data["total"] == data["catalogSize"] == data["retrieval"]["catalogSize"] == 87980
    assert search(req, "The Abominable Bride") == {"150548"}
    assert search(req, "205303") == {"205303"}
    assert search(req, "Emma", since=1996, until=1996) == {"838", "26958"}
    assert {"66140", "85070"} <= search(req, "Blackout", since=2007, until=2007)
    for main, key in [("5264", "144426"), ("6003", "144606")]:
        assert search(req, main) == {main}
        assert search(req, key) == {key}
        assert search(req, main, official=1) == search(req, key, official=1) == {key}
        first = get(req, f"movies/{main}/clips")
        second = get(req, f"movies/{key}/clips")
        assert first["movieId"] == main and second["movieId"] == key
        assert first["official"] == second["official"] and len(first["official"]) >= 3
        assert req.post(base + "/api/feed/favorites", data={"ids": [main, key]}).status == 400
        page.goto(base + "/movies/?movie=" + main)
        expect(page.locator("#details .official-release")).to_have_count(len(first["official"]))
        mark = page.locator("#details .ratings .negative")
        expect(mark).to_have_attribute("aria-pressed", "false")
        with page.expect_response(base + "/api/movies/signals") as response:
            mark.click()
        assert response.value.ok
        expect(page.locator("#toast")).to_contain_text("7 дней")
        assert get(req, "feed/cinema?limit=9")["scope"]["hidden"] == 1
        assert not search(req, key, official=1) and not search(req, main, official=1)
        assert search(control.request, key, official=1) == {key}
        assert req.post(base + "/api/feed/favorites", data={"ids": [main]}).status == 409
        # Explicit unrestricted searches can recover a movie for undo.
        page.goto(base + "/movies/?movie=" + key)
        expect(mark).to_have_attribute("aria-pressed", "true")
        page.screenshot(path=out / f"release-{key}.png")
        with page.expect_response(base + "/api/movies/signals") as response:
            mark.click()
        assert response.value.ok
        assert search(req, main, official=1) == {key}
        assert get(req, "feed/cinema?limit=9")["scope"]["hidden"] == 0
    assert not errors, errors
    ctx.close()
    control.close()
    browser.close()
print("PASS alias lookup, disambiguation, source continuity, veto, undo and isolation")
