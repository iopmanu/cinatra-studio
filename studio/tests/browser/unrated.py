"""Keep filters, cursors and impression receipts separate while discovering new titles."""

from urllib.parse import urlsplit

from common import arguments, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated instance with the official directory")
errors = []


def offline(route):
    if route.request.url.startswith(base + "/"):
        route.continue_()
    else:
        if (
            urlsplit(route.request.url).hostname != "i.ytimg.com"
            or route.request.resource_type != "image"
        ):
            errors.append("Unexpected request")
        route.abort()


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 1336, "height": 780}, reduced_motion="reduce")
    ctx.route("**/*", offline)
    ctx.set_default_timeout(13000)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    api = base + "/api/feed/cinema?limit=9"
    entry = base + "/feed/cinema.html"
    request = ctx.request

    def shown():
        return page.locator("[data-movie]").evaluate_all("nodes=>nodes.map(n=>n.dataset.movie)")

    page.goto(entry)
    expect(page.locator("#current")).to_be_visible()
    start = shown()
    assert len(start) == 9
    target = start[1:4]
    for mid in target:
        assert request.post(base + "/api/movies/signals", data={"id": mid, "weight": 1}).ok
    toggle = page.locator("#unrated")
    with page.expect_response(api + "&unrated=1") as response:
        toggle.check()
    data = response.value.json()
    expect(toggle).to_be_checked()
    expect(toggle).to_be_enabled()
    assert page.url == entry + "?unrated=1"
    assert len(shown()) == 9 and set(shown()).isdisjoint(target)
    assert data["scope"]["rated"] == 3
    assert data["page"]["total"] == data["scope"]["films"] - 3 - data["scope"]["seen"]
    page.locator("#available").click()
    expect(page.locator("#why-count")).to_contain_text("оценками")
    for width in [1336, 390, 320]:
        page.set_viewport_size({"width": width, "height": 850})
        bad = page.evaluate("""()=>['html','#coverage','#current','#grid','#exclusions'].filter(s=>{
            const el=document.querySelector(s);return el.scrollWidth>el.clientWidth+1})""")
        assert not bad, bad
        page.screenshot(path=out / f"unrated-{width}.png", animations="disabled")
    page.locator("#available").click()
    first = set(shown())
    page.locator("#more").click()
    expect(page.locator("[data-movie]")).to_have_count(18)
    assert len(set(shown())) == 18 and set(shown()).isdisjoint(target) and first <= set(shown())
    with page.expect_response(api + "&unrated=1"):
        page.reload()
    expect(toggle).to_be_checked()
    expect(toggle).to_be_enabled()
    assert set(shown()).isdisjoint(target)
    # On a failed filter change, keep the previous URL, list and switch in sync.
    before = shown()
    page.route(api, lambda r: r.fulfill(status=503, json={"error": "test"}), times=1)
    with page.expect_response(api) as failed:
        toggle.click()
    assert failed.value.status == 503
    expect(toggle).to_be_checked()
    expect(toggle).to_be_enabled()
    assert page.url == entry + "?unrated=1" and shown() == before
    with page.expect_response(api):
        toggle.uncheck()
    expect(toggle).to_be_enabled()
    expect(toggle).not_to_be_checked()
    assert page.url == entry
    assert not errors, errors
    browser.close()
    print("PASS unrated discoverability, paging, 3 widths, reload, failed transition, undo")
