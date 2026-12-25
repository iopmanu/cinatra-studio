"""Exercise the first-party counters with isolated profiles and no outbound navigations."""

from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, artwork, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a private QA database")

path = base + "/feed/cinema.html"
api = base + "/api/feed/cinema/activity"


def exercise(browser, width):
    ctx = browser.new_context(viewport={"width": width, "height": 820}, reduced_motion="reduce")
    errors = []
    page = ctx.new_page()
    page.set_default_timeout(14000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def block(r):
        if r.request.url.startswith(base + "/"):
            return r.continue_()
        if not artwork(r.request):
            errors.append("unexpected outbound request")
        r.abort()

    ctx.route("**/*", block)
    # Test the actual handlers and keyboard path without leaving the application.
    page.add_init_script("""document.addEventListener('click',e=>{
      if(e.target.closest('a[target="_blank"]')) e.preventDefault()
    },true)""")
    assert ctx.request.post(base + "/api/feed/favorites", data={"ids": ["1721", "1265"]}).ok

    def summary():
        response = ctx.request.get(api)
        assert response.ok
        return response.json()["cinema"]

    assert not summary()["cards"]
    page.goto(path)
    expect(page.locator("#current[data-movie]")).to_be_visible()
    toggle = page.locator(".toggle-order")
    if not toggle.count():
        for tile in page.locator("#grid .tile").all()[:6]:
            tile.click()
            if toggle.count():
                break
    expect(toggle).to_be_visible()
    current = page.locator("#current").get_attribute("data-movie")

    def send(selector):
        with page.expect_response(lambda r: r.url == api and r.request.method == "POST") as response:
            page.locator(selector).focus()
            page.keyboard.press("Enter")
        assert response.value.ok
        return response.value.request.post_data_json

    assert send(".scene-tabs button:nth-child(2)")["type"] == "select"
    assert send(".scene-tabs button:first-child")["type"] == "select"
    assert summary()["selected"] == 1
    assert summary()["opened"] == 0
    first = send("#current .primary")
    assert first["type"] == "open" and not first["original"]
    toggle.click()
    assert send("#current .poster")["original"]
    got = summary()
    assert got["personalFirst"] == got["personalOpens"] == got["opened"] == 1
    assert got["cards"] >= got["multiple"] >= got["selected"] == 1
    assert got["originalOpens"] == 0
    page.locator("#activity-open").click()
    expect(page.locator("#activity")).to_be_visible()
    expect(page.locator("#cards-selected")).to_have_text("1")
    expect(page.locator("#cards-opened")).to_have_text("1")
    expect(page.locator("#click-rate")).not_to_have_text("—")
    expect(page.locator("#ordered-insight")).to_contain_text("1 из 1")
    page.locator("#activity summary").click()
    expect(page.locator("#activity details")).to_contain_text("не подтверждает просмотр")
    assert page.evaluate("""()=>['html','#activity','#activity dl','#accounting','#coverage'].every(s=>{
      const el=document.querySelector(s);return el.scrollWidth<=el.clientWidth+1})""")
    page.screenshot(path=out / f"activity-{width}.png")
    page.keyboard.press("Escape")
    expect(page.locator("#activity-open")).to_be_focused()
    page.locator("#exclusions summary").click()
    expect(page.locator("#accounting")).to_be_visible()
    assert page.evaluate("""()=>['html','#coverage','#why-count','#accounting'].every(s=>{
      const el=document.querySelector(s);return el.scrollWidth<=el.clientWidth+1})""")
    # GET and changes of client-side order do not add any opens.
    page.reload()
    expect(page.locator("#current[data-movie]")).to_be_visible()
    assert current not in page.locator("[data-movie]").evaluate_all("els=>els.map(el=>el.dataset.movie)")
    assert summary()["opened"] == 1
    other = browser.new_context()
    assert other.request.get(api).json()["cinema"]["cards"] == 0
    assert other.request.post(api, data=first).status == 410
    other.close()
    assert ctx.request.delete(base + "/api/events").ok
    assert summary()["cards"] == 0 and ctx.request.post(api, data=first).status == 410
    assert not errors, errors
    ctx.close()


with sync_playwright() as playwright:
    browser = launch(playwright)
    for width in (1366, 390, 320):
        exercise(browser, width)
    browser.close()
print("PASS isolated activity, deduplication, first choice, reset and expiry of old receipts")
