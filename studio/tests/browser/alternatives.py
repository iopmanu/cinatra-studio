"""A catalog-only film can lead to real scene links without changing the viewer profile."""

from urllib.parse import urlsplit

from common import arguments, launch
from playwright.sync_api import expect, sync_playwright


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test instance with the full demo")
errors = []
movie = "217465"
detail = base + "/movies/?movie=" + movie
path = base + "/api/movies/" + movie + "/alternatives"


def local(route):
    url = route.request.url
    if url.startswith(base + "/"):
        route.continue_()
        return
    if urlsplit(url).hostname != "i.ytimg.com" or route.request.resource_type != "image":
        errors.append("Unexpected external request")
    route.abort()


def ids(tab):
    return tab.locator(".alternative").evaluate_all("els => els.map(e => e.dataset.id)")


def profile(ctx):
    r = ctx.request.get(base + "/api/movies?limit=1")
    assert r.ok
    return r.json()["profile"]


def layout(tab, name):
    expect(tab.locator("#details")).to_be_visible()
    assert tab.locator("#details, .other-scenes, .alternative").evaluate_all(
        "els => els.every(el => el.scrollWidth <= el.clientWidth + 1)"
    )
    tab.screenshot(path=out / (name + ".png"))


with sync_playwright() as p:
    b = launch(p)
    ctx = b.new_context(viewport={"width": 1330, "height": 865}, device_scale_factor=1)
    ctx.set_default_timeout(15000)
    ctx.route("**/*", local)
    tab = ctx.new_page()
    tab.on("pageerror", lambda e: errors.append(str(e)))
    with tab.expect_response(path) as response:
        tab.goto(detail)
    assert response.value.ok
    links = tab.locator(".alternative")
    expect(links).to_have_count(3)
    expect(tab.locator(".missing-clips")).to_contain_text("пока нет сцен")
    expect(tab.locator(".missing-clips a")).to_have_attribute("href", "/?upload=1&movie=" + movie)
    assert profile(ctx) == [] and len(set(ids(tab))) == 3 and movie not in ids(tab)
    layout(tab, "catalog")
    source = ids(tab)[1]
    button = tab.locator(f'.alternative[data-id="{source}"] button')
    button.focus()
    button.press("Enter")
    expect(tab.locator(".official-list")).to_be_visible()
    assert not tab.locator(".other-scenes").count() and "movie=" + source in tab.url
    # A recommendation can carry two links. Only the first leaves Studio.
    scenes = ctx.request.get(base + "/api/movies/" + source + "/clips").json()["official"]
    assert scenes
    expected = []
    for scene in scenes:
        video = scene["videoId"]
        origin = (
            "https://www.rottentomatoes.com/m/" + scene["slug"] + "/videos/"
            if scene.get("site") == "rt"
            else "https://www.youtube.com/watch?v="
        )
        expected.append((origin + video, "_blank", "official-release"))
        if scene.get("related"):
            expected.append((base + "/find.html?scope=cinema&reference=" + video, "", "related-scenes"))
    links_in_list = tab.locator(".official-list a").evaluate_all(
        "items => items.map(a => [a.href, a.target, a.className])"
    )
    assert list(map(tuple, links_in_list)) == expected
    tab.click("#backToMovie")
    expect(button).to_be_focused()
    assert "movie=" + movie in tab.url and profile(ctx) == []
    for width in (390, 320):
        tab.set_viewport_size({"width": width, "height": 720})
        layout(tab, "catalog-" + str(width))
    # Changing a rating in another tab must remove the corresponding alternative.
    other = ctx.new_page()
    other.on("pageerror", lambda e: errors.append(str(e)))
    other.goto(base + "/movies/?movie=" + source)
    with other.expect_response(base + "/api/movies/signals") as saved:
        other.locator("#details .ratings .negative").click()
    assert saved.value.ok
    tab.bring_to_front()
    expect(button).to_have_count(0)
    expect(links).to_have_count(3)
    assert source not in ids(tab)
    tab.reload()
    expect(links).to_have_count(3)
    assert source not in ids(tab)
    other.close()
    tab.route(path, lambda route: route.fulfill(status=503, json={"error": "offline"}))
    tab.reload()
    expect(tab.locator(".other-scenes")).to_contain_text("Не удалось найти фильмы")
    expect(tab.locator(".missing-clips a")).to_be_visible()
    tab.unroute(path)
    tab.locator(".other-scenes button").click()
    expect(links).to_have_count(3)
    tab.route(path, lambda route: route.fulfill(json={"items": []}))
    with tab.expect_response(path):
        tab.reload()
    expect(tab.locator(".missing-clips")).to_be_visible()
    expect(tab.locator(".other-scenes")).to_be_hidden()
    expect(tab.locator("#findSimilar")).to_be_enabled()
    assert not errors, errors
    b.close()
    print(
        "PASS: three alternatives, read-only visit, official scenes, keyboard return, veto, retry, empty"
    )
