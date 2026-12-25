"""Check changes in per-film external order without opening a third-party player."""

from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, artwork, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a private QA database")


def check(browser, width):
    context = browser.new_context(viewport={"width": width, "height": 840}, reduced_motion="reduce")
    page = context.new_page()
    page.set_default_timeout(15000)
    errors = []

    def route(r):
        if r.request.url.startswith(base + "/"):
            return r.continue_()
        if not artwork(r.request):
            errors.append(r.request.resource_type)
        r.abort()

    context.route("**/*", route)
    page.on("pageerror", lambda e: errors.append(str(e)))

    def gallery(mid, neutral=False):
        endpoint = base + f"/api/movies/{mid}/clips" + ("?mode=popular" if neutral else "")
        reply = context.request.get(endpoint)
        assert reply.ok
        return reply.json()["official"]

    original = gallery("2571")
    assert original and "plainRank" not in original[0]
    assert context.request.post(base + "/api/feed/favorites", data={"ids": ["1721", "1265"]}).ok
    personal = gallery("2571")
    assert len(personal) == len(original) > 2 and personal[0]["plainRank"] != 1
    assert original == gallery("2571", True)

    def watch(x):
        return "https://www.youtube.com/watch?v=" + x["videoId"]

    def name(x):
        return x.get("name") or x.get("caption") or x["title"]

    page.goto(base + "/movies/?official=1&movie=2571")
    links = page.locator("#details .official-release")
    expect(links).to_have_count(len(original))
    expect(links.first).to_have_attribute("href", watch(personal[0]))
    expect(links.first).to_contain_text(name(personal[0]))
    toggle = page.locator(".official-heading button")
    expect(toggle).to_be_visible()
    page.screenshot(path=out / f"details-{width}.png")
    for order in (original, personal):
        toggle.click()
        assert links.evaluate_all("(a)=>a.map(x=>x.href)") == [watch(s) for s in order]
    assert gallery("2571") == personal
    page.goto(base + "/feed/cinema.html")
    expect(page.locator("#current[data-movie]")).to_be_visible()
    link = page.locator("#current .primary")
    toggle = page.locator(".toggle-order")
    if toggle.count() == 0:
        for tile in page.locator("#grid .tile").all()[:6]:
            tile.click()
            if toggle.count():
                break
    expect(toggle).to_be_visible()
    mid = page.locator("#current").get_attribute("data-movie")
    variants = [gallery(mid, flag) for flag in (False, True, False)]
    for n, values in enumerate(variants):
        if n:
            toggle.focus()
            page.keyboard.press("Enter")
            expect(toggle).to_be_focused()
        expect(link).to_have_attribute("href", watch(values[0]))
        expect(page.locator("#current .credit")).to_contain_text(name(values[0]))
        minutes, seconds = divmod(values[0]["seconds"], 60)
        expect(page.locator("#current .runtime")).to_have_text(f"{minutes}:{seconds:02}")
        count = page.locator(".scene-tabs button").count()
        assert count == len(values)
        for i, row in enumerate(values):
            minutes, seconds = divmod(row["seconds"], 60)
            expect(page.locator(".scene-tabs .length").nth(i)).to_have_text(f"{minutes}:{seconds:02}")
        expect(page.locator("audio,video,iframe,embed")).to_have_count(0)
    assert not page.evaluate("document.documentElement.scrollWidth>window.innerWidth")
    page.screenshot(path=out / f"cinema-{width}.png")
    assert not errors, errors
    context.close()
    print(width, mid, len(personal), len(variants[0]))


with sync_playwright() as p:
    browser = launch(p)
    for w in [1366, 390, 320]:
        check(browser, w)
    browser.close()
