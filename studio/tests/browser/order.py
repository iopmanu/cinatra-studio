"""Model comparison on a local Studio with the optional learned policy enabled."""
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test instance.")
with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 1320, "height": 1040}, reduced_motion="reduce")
    page = ctx.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    find = page.locator
    api = base + "/api/movies/order?profile="
    page.goto(base + "/movies/")
    find("#retrieval summary").click()
    expect(find("#orderPreview")).to_be_visible()
    assert ctx.request.get(api + "mine").json()["signals"] == 0
    find("#orderPreview").click()
    expect(find("#after a")).to_have_count(10)
    def films(key):
        return find("#" + key + " a").evaluate_all("(nodes) => nodes.map(n => n.dataset.film)")
    def verify(profile):
        sample = ctx.request.get(api + profile).json()
        assert sample["policy"] == "learned"
        for key, origin in (("before", "baseline"), ("after", "ranked")):
            expected = [r["movie"]["id"] for r in sample[origin]]
            assert films(key) == expected and len(set(expected)) == 10
        count = len(set(films("after")) - set(films("before")))
        assert int(find("#entered").inner_text()) == count
        print(profile, sample["signals"], sample["pool"], count)
        return count
    changes = verify("animation")
    assert changes > 0
    page.mouse.move(1, 1)
    page.screenshot(path=out / "order-desktop.png", full_page=True)
    ids = films("after")
    find("#swaps").click()
    expect(find("#after a")).to_have_count(changes)
    assert not set(films("before")).intersection(films("after"))
    find("#swaps").click()
    page.set_viewport_size({"width": 390, "height": 844})
    expect(find("#after a").first).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=out / "order-mobile.png", full_page=True)
    find('button[data-side="before"]').click()
    expect(find("#before a").first).to_be_visible()
    find('button[data-side="after"]').click()
    with page.expect_response(api + "thriller"):
        find('[data-profile="thriller"]').click()
    expect(find("#results")).to_be_visible()
    verify("thriller")
    assert films("after") != ids
    find('[data-profile="mine"]').click()
    expect(find("#rate")).to_be_visible()
    assert ctx.request.get(api + "mine").json()["signals"] == 0
    for mid, weight in [("1", 1), ("318", -1), ("593", 1)]:
        assert ctx.request.post(base + "/api/movies/signals", data={"id": mid, "weight": weight}).ok
    page.reload()
    expect(find("#after a")).to_have_count(10)
    verify("mine")
    assert not {"1", "318", "593"}.intersection(films("after") + films("before"))
    target = films("after")[0]
    find('button[data-side="after"]').click()
    find("#after a").first.click()
    expect(find("#details")).to_be_visible()
    assert "movie=" + target in page.url
    assert not errors, errors
    ctx.close()
    browser.close()
