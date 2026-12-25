"""Compare a read-only preview with the saved recommendation page on an isolated server."""

from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated instance")


def check(browser, width, height):
    context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
    page = context.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base + "/") else r.abort())
    find = page.locator
    req = page.request

    def state():
        data = req.get(base + "/api/movies?limit=24").json()
        return (
            [m["id"] for m in data["items"][:10]],
            [(m["id"], m["weight"]) for m in data["profile"] if m["origin"] == "manual"],
        )

    def layout(name):
        page.screenshot(path=out / f"{name}-{width}.png")
        assert not page.evaluate("""() => [...document.querySelectorAll(
            'html,dialog[open],#taste-picker,.picker-actions,#pick-options,#pick-preview'
        )].filter(n=>n.clientWidth && n.clientWidth+1<n.scrollWidth).map(n=>[n.id,n.clientWidth,n.scrollWidth])""")

    def pick(movie):
        choice = find('#pick-options [data-movie="' + movie + '"]')
        if not choice.is_visible():
            name = {"2571":"Матрица", "356":"Форрест Гамп", "318":"Побег из Шоушенка"}[movie]
            find("#pick-search").fill(name)
            expect(choice).to_be_visible()
            choice.click()
            find("#pick-search").fill("")
            expect(find("#pick-options button")).to_have_count(6)
            expect(choice).to_be_visible()
        else:
            choice.click()

    def preview():
        rows = find("#pick-preview li")
        expect(rows).to_have_count(10)
        expect(find("#pick-preview button")).to_be_in_viewport(ratio=0.8)
        expect(find("#pick-save")).to_be_in_viewport(ratio=0.9)
        return rows.evaluate_all("rows=>rows.map(r=>r.dataset.id)")

    page.goto(base + "/movies/?taste=1")
    expect(find("#pick-options button")).to_have_count(6)
    first = state()
    assert not first[1]
    layout("initial")
    pick("2571")
    chosen = preview()
    assert chosen != first[0] and "2571" not in chosen
    assert state() == first
    layout("single")
    page.keyboard.press("Escape")
    expect(find("#taste-dialog")).not_to_be_visible()
    assert state() == first
    page.reload()
    expect(find("#results .card")).to_have_count(24)
    if not find("#taste-dialog").is_visible():
        find("#choose-taste").click()
    pick("2571")
    pick("356")
    pick("318")
    guessed = preview()
    assert not set(guessed) & {"2571", "356", "318"}
    layout("picked")
    find("#pick-preview button").click()
    expect(find("#pick-preview li").last).to_be_visible()
    layout("full")
    find("#pick-preview button").click()
    pick("356")
    final = preview()
    assert "2571" not in final and "318" not in final
    assert state() == first
    with page.expect_response(lambda r: "/api/movies?" in r.url and r.request.method == "GET"):
        find("#pick-save").click()
    expect(find("#taste-dialog")).not_to_be_visible()
    assert state() == (final, [("318", 1), ("2571", 1)])
    page.wait_for_function(
        "ids=>JSON.stringify([...document.querySelectorAll('#results .card')].slice(0,10).map(e=>e.dataset.id))===JSON.stringify(ids)",
        arg=final,
    )
    layout("saved")

    # Preview is optional. Suppressing this one request cannot prevent
    # an explicit save, nor can a failed preview change the profile.
    if width == 390:
        page.route("**/api/feed/favorites/preview", lambda route: route.fulfill(status=503, json={}))
        find("#choose-taste").click()
        first_option = find("#pick-options button").first
        selected = first_option.get_attribute("data-movie")
        first_option.click()
        expect(find("#pick-preview")).to_contain_text("Повторить сравнение")
        assert state() == (final, [("318", 1), ("2571", 1)])
        find("#pick-save").click()
        expect(find("#taste-dialog")).not_to_be_visible()
        assert state()[1] == [(selected, 1), ("318", 1), ("2571", 1)]
    assert not errors, errors
    context.close()


with sync_playwright() as p:
    browser = launch(p)
    for viewport in [(390, 844), (320, 640), (1365, 900)]:
        check(browser, *viewport)
    browser.close()
    print("OK: projected and actual top ten, cancellation, revised selection and browser refresh")
