"""Cross-surface release smoke test for a disposable, full Studio install."""

from collections import Counter
from urllib.parse import urlsplit

from common import arguments, artwork, catalog_size, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated instance")


def visit(browser, width, height):
    ctx = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
    page = ctx.new_page()
    page.set_default_timeout(12000)
    errors = []
    deliveries = Counter()
    find = page.locator
    page.on("pageerror", lambda error: errors.append(str(error)))

    def local(route):
        req = route.request
        if req.url.startswith(base + "/"):
            if req.url.endswith("/api/feed/shown"):
                deliveries[req.post_data_json["display"]] += 1
            return route.continue_()
        if not artwork(req):
            errors.append(req.url)
        return route.abort()

    def header():
        expect(find(".destinations > *")).to_have_text(["Лента", "Фильмы", "Студия"])
        expect(find("#findScenes")).to_be_in_viewport()
        expect(find("#findScenes")).to_have_attribute("href", "/find.html?scope=all")
        expect(find(".new-video")).to_have_accessible_name("Загрузить видео")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")

    page.route("**/*", local)
    with page.expect_response(lambda r: "/api/feed/cinema?" in r.url) as fresh:
        page.goto(base + "/feed/")
    data = fresh.value.json()
    assert data["scope"]["catalog"] == catalog_size()
    top = data["items"]
    assert len(top) == 9 and sum(m["year"] >= 2024 for m in top) >= 4
    assert top[0]["release"]["votes"] >= 1000
    expect(find("#current .reason")).to_contain_text("TMDB")
    expect(find("#grid button")).to_have_count(8)
    header()
    page.screenshot(path=out / f"feed-{width}.png")
    # Open another surface while lower rows enter range, then resume.
    find("#activity-open").click()
    expect(find("#activity")).to_be_visible()
    page.keyboard.press("Escape")
    page.evaluate("window.scrollTo(0,document.body.scrollHeight)")
    first = find("#inside .tile").first
    expect(first).to_be_visible()
    local_keys = find("#inside .tile").evaluate_all("nodes=>nodes.map(n=>n.dataset.key)")
    assert len(set(local_keys)) == len(local_keys) == 4
    key = first.get_attribute("data-key")
    receipt = first.get_attribute("data-receipt")
    first.click()
    video = find("#screen video")
    expect(video).to_be_visible()
    for _ in range(60):
        if video.evaluate("v=>v.currentTime") >= 0.3:
            break
        page.wait_for_timeout(100)
    assert video.evaluate("v=>v.currentTime") >= 0.3
    expect(find("#screen .screen-credit")).to_be_visible()
    page.screenshot(path=out / f"clip-{width}.png")
    with page.expect_response(
        lambda r: r.url.endswith("/api/events") and r.request.post_data_json["type"] == "dislike"
    ):
        find("#screen .screen-actions button").last.click()
    expect(find("#screen")).not_to_be_visible()
    assert deliveries[receipt] == 1
    assert key not in find("#inside .tile").evaluate_all("nodes=>nodes.map(n=>n.dataset.key)")
    page.reload()
    expect(find("#current .less")).to_be_visible()
    assert key not in [
        c["filmKey"]
        for c in ctx.request.get(base + "/api/feed?limit=12&collection=modern").json()["clips"]
    ]
    with page.expect_response(
        lambda r: "/api/feed/cinema?" in r.url and "since=2024" in r.url
    ) as recent:
        find("#premieres").click()
    items = recent.value.json()["items"]
    assert len(items) == 9 and all(m["year"] >= 2024 for m in items)
    expect(find("#inside")).not_to_be_visible()
    expect(find("#recent")).to_be_enabled()
    expect(find("#recent")).to_have_value("2024")
    expect(find("#premieres")).to_have_text("Все годы")
    with page.expect_response(lambda r: "/api/feed/cinema?" in r.url and "cursor=" in r.url) as nxt:
        find("#more").click()
    alt = nxt.value.json()["items"]
    assert not {m["id"] for m in items}.intersection(m["id"] for m in alt)
    assert all(m["year"] >= 2024 for m in alt)
    page.keyboard.press("Control+k")
    expect(find("#all")).to_have_attribute("aria-pressed", "true")
    header()
    search = find("#description")
    expect(search).to_be_focused()
    search.fill("Дюна")
    search.press("Enter")
    expect(find("#titles .title-card").first).to_contain_text("Дюна")
    expect(find("#publishers .release").first).to_be_visible()
    expect(find("#playable .hits")).to_have_attribute("aria-busy", "false")
    page.screenshot(path=out / f"search-{width}.png")
    find("#publishers .release").first.click()
    expect(find("#details .official-release").first).to_be_visible()
    page.keyboard.press("Escape")
    header()
    find(".destinations a").last.click()
    expect(find("#findScenes")).to_be_visible()
    header()
    find("#findScenes").click()
    expect(find("#description")).to_be_focused()
    find(".destinations a").nth(1).click()
    expect(find("#results .card").first).to_be_visible()
    header()
    previews = find("#previews img")
    expect(previews.first).to_be_attached()
    assert previews.evaluate_all("nodes => nodes.length > 60 && nodes.every(n => n.loading === 'lazy')")
    assert previews.evaluate_all("nodes => nodes.some(n => !n.naturalWidth)")
    previews.last.scroll_into_view_if_needed()
    previews.last.evaluate("n => n.decode()")
    find(".global").scroll_into_view_if_needed()
    find(".destinations a").first.click()
    expect(find("#current .less")).to_be_visible()
    header()
    assert not errors, errors
    ctx.close()
    print("PASS", width)


with sync_playwright() as pw:
    # Shared fonts and icons never create or renew a profile. Page documents
    # and data must remain private even if an asset is still in the cache.
    public = pw.request.new_context()
    for asset in ("/onest.woff2", "/mark.svg", "/tmdb.svg", "/movies/posters.svg"):
        response = public.get(base + asset)
        assert response.ok and "set-cookie" not in response.headers, asset
        assert response.headers["cache-control"] == "private, max-age=86400"
    for private in ("/feed/", "/api/feed/cinema?limit=9", "/movies/", "/api/jobs"):
        response = public.get(base + private)
        assert response.ok and "no-store" in response.headers["cache-control"], private
    public.dispose()
    browser = launch(pw)
    for size in [(375, 812), (1440, 900)]:
        visit(browser, *size)
    browser.close()
