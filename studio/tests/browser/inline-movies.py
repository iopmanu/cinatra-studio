"""A local scene stays in place while a separate optional film recommendation changes."""

from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a separate QA database")
url = base + "/feed/?play=1"
endpoint = base + "/api/feed/cinema"
active = ".card[aria-current=true] "
shelf = active + ".movie-suggestion"
errors = []


def isolated(browser, width, height):
    context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")

    def local(route):
        if route.request.url.startswith(base + "/"):
            return route.continue_()
        errors.append("Unexpected third-party request")
        route.abort()

    context.route("**/*", local)
    page = context.new_page()
    page.set_default_timeout(13000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    return context, page


def start(page, link=url):
    page.goto(link)
    expect(page.locator(active + "video")).to_have_count(1)
    expect(page.locator("#feed")).to_have_attribute("aria-busy", "false")


def advance(page, n=1):
    for _ in range(n):
        page.locator("#next").click()


def metrics(context):
    response = context.request.get(endpoint + "/activity")
    assert response.ok
    return response.json()


def walk(browser, width, height):
    context, page = isolated(browser, width, height)
    if width == 1366:
        assert context.request.post(base + "/api/feed/favorites", data={"ids": ["1721", "1265"]}).ok
    reference = context.request.get(endpoint, params={"surface": "feed", "limit": 9}).json()
    assert reference["scope"]["local"] >= 1
    assert metrics(context)["feed"]["cards"] == 0
    calls = []
    page.on("request", lambda r: calls.append(r.url))
    with page.expect_response(base + "/api/feed?limit=12") as response:
        start(page)
    batch = response.value.json()
    text = page.locator(".feed-size:visible").inner_text()
    assert str(batch["funnel"]["films"]) in text and str(batch["page"]["total"]) in text, text
    assert not any(r.startswith(endpoint) for r in calls)
    expected = reference["items"][0]
    with page.expect_response(endpoint + "/shown") as seen:
        advance(page, 2)
        item = page.locator(shelf)
        expect(item).to_have_attribute("data-film", expected["id"])
        expect(page.locator(".card")).to_have_count(12)
        expect(page.locator(shelf + " a")).to_have_attribute(
            "href", "/movies/?official=1&movie=" + expected["id"]
        )
        item.evaluate("el=>el.closest('.card').querySelector('video').dataset.check='original'")
        assert page.evaluate("""()=>['html','#feed','.card[aria-current] .meta','.card[aria-current] .movie-suggestion'].every(s=>{
          const n=document.querySelector(s);
          return n.scrollWidth<=n.clientWidth+1
        })"""), width
        assert (
            item.bounding_box()["y"] + item.bounding_box()["height"]
            <= page.locator("#feed").bounding_box()["y"]
            + page.locator("#feed").bounding_box()["height"]
            + 1
        )
        page.screenshot(path=out / f"inline-{width}.png")
    assert seen.value.ok
    assert metrics(context)["feed"]["cards"] == 1
    assert metrics(context)["cinema"]["cards"] == 0
    assert expected["id"] not in [
        m["id"] for m in context.request.get(endpoint + "?limit=9").json()["items"]
    ]
    other = browser.new_context()
    assert metrics(other)["feed"]["cards"] == 0
    other.close()
    # The user can dismiss the suggestion without disliking the current video.
    failures = endpoint + "/hide"
    page.route(failures, lambda r: r.fulfill(status=503, body="{}"), times=1)
    page.locator(shelf + " button").click()
    expect(page.locator("#toast-message")).to_contain_text("Не удалось")
    expect(item).to_be_visible()
    with page.expect_response(failures) as hiding:
        page.locator(shelf + " button").click()
    assert hiding.value.ok
    expect(page.locator("#undo")).to_be_visible()
    expect(item).to_have_count(0)
    prior = sum("cursor=" in r for r in calls)
    with page.expect_response(base + "/api/feed/restore") as undo:
        page.locator("#undo").click()
    data = undo.value.json()
    assert data.get("display") and data["local"] is False
    expect(item).to_have_attribute("data-display", data["display"])
    expect(page.locator(active + "video")).to_have_attribute("data-check", "original")
    assert sum("cursor=" in r for r in calls) == prior
    # A details click is distinct from following a video link.
    page.evaluate("""()=>document.addEventListener('click',e=>{
      if(e.target.closest('.movie-suggestion-link')) e.preventDefault()
    },true)""")
    with page.expect_response(endpoint + "/activity") as details:
        page.locator(shelf + " a").click()
    assert details.value.ok
    assert metrics(context)["feed"]["details"] == 1
    assert metrics(context)["feed"]["opened"] == 0
    page.locator(shelf + " button").click()
    expect(page.locator("#undo")).to_be_visible()
    start(page)
    advance(page, 2)
    expect(item).to_be_visible()
    assert item.get_attribute("data-film") != expected["id"]
    page.locator("#history").click()
    key = "movie:" + expected["id"]
    expect(page.locator(f'#hidden-list li[data-film="{key}"]')).to_be_visible()
    page.locator("#close").click()
    if width == 390:
        unique = []
        for i in range(10):
            if i:
                advance(page, 5)
            expect(item).to_be_visible()
            unique.append(item.get_attribute("data-film"))
        assert len(set(unique)) == 10 and expected["id"] not in unique
        assert any(r.startswith(endpoint + "?") and "cursor=" in r for r in calls)
        # The feed keeps the first 12 anchors, an 11-card sliding window,
        # the tail and at most one focused anchor. No decoder was activated.
        assert page.locator("#feed video").count() <= 25
        expect(page.locator("video[src],.movie-suggestion img,.movie-suggestion video")).to_have_count(0)
    context.close()


def quick_refresh(browser):
    ctx, page = isolated(browser, 390, 844)
    start(page)
    # A prefetched page, a brief scroll and an open dialog are not impressions.
    advance(page, 2)
    item = page.locator(shelf)
    expect(item).to_be_visible()
    film = item.get_attribute("data-film")
    page.locator("#history").click()
    page.wait_for_timeout(1150)
    assert metrics(ctx)["feed"]["cards"] == 0
    page.locator("#close").click()
    advance(page)
    page.wait_for_timeout(1150)
    assert metrics(ctx)["feed"]["cards"] == 0
    with page.expect_response(endpoint + "/shown") as visible:
        page.locator("#prev").click()
        expect(item).to_be_visible()
        assert item.get_attribute("data-film") == film
    assert visible.value.ok
    page.locator("#refresh").click()
    expect(page.locator(".card[aria-current]")).to_have_attribute("data-index", "0")
    advance(page, 2)
    expect(item).to_be_visible()
    assert item.get_attribute("data-film") != film
    # Reload before the acknowledgement is read by the original tab.
    hidden = item.get_attribute("data-film")
    item.locator("button").click()
    page.reload()
    expect(page.locator(active + "video")).to_have_count(1)
    advance(page, 2)
    expect(item).to_be_visible()
    assert item.get_attribute("data-film") not in (film, hidden)
    page.locator("#history").click()
    expect(page.locator(f'#hidden-list li[data-film="movie:{hidden}"]')).to_be_visible()
    ctx.close()


def no_suggestions(browser):
    ctx, page = isolated(browser, 390, 844)
    calls = []
    page.on("request", lambda r: calls.append(r.url))
    for suffix in ["?collection=modern", "?taste=genres", "?job=demo"]:
        start(page, base + "/feed/" + suffix)
        if page.locator(".card").count() >= 3:
            advance(page, 2)
        page.wait_for_timeout(350)
        expect(page.locator(".movie-suggestion")).to_have_count(0)
    assert not any(r.startswith(endpoint) for r in calls)
    page.route(endpoint + "?*", lambda r: r.fulfill(status=503, body="{}"))
    start(page)
    advance(page, 2)
    page.wait_for_timeout(550)
    expect(page.locator(".movie-suggestion")).to_have_count(0)
    advance(page)
    expect(page.locator(".card[aria-current]")).to_have_attribute("data-index", "3")
    ctx.close()


with sync_playwright() as p:
    browser = launch(p)
    for w, h in [(320, 640), (390, 844), (1366, 768)]:
        print("Testing", w, h, flush=True)
        walk(browser, w, h)
    quick_refresh(browser)
    no_suggestions(browser)
    assert not errors, errors[:2]
    browser.close()
print(
    "PASS optional film links, separate counts, undo without draining the feed, two cursors and failure isolation"
)
