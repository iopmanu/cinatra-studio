"""Paginate real movie pages, then change ratings across requests without broadcasting."""

from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a private QA installation")


def check(browser, width, height):
    context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
    page = context.new_page()
    page.set_default_timeout(18000)
    page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base + "/") else r.abort())
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    find = page.locator

    def page_query(res):
        url = urlsplit(res.url)
        return url.path == "/api/movies" and "view=cards" in url.query

    def cards():
        return find("#results article.card").evaluate_all("nodes=>nodes.map(n=>n.dataset.id)")

    def more(offset):
        with page.expect_response(page_query) as res:
            find("#more").click()
        assert res.value.ok
        query = parse_qs(urlsplit(res.value.url).query)
        assert query["offset"] == [str(offset)]
        chunk = res.value.json()
        assert "showcase" not in chunk and "videoRanking" not in chunk
        return [m["id"] for m in chunk["items"]]

    page.goto(base + "/movies/")
    expect(find("#results .card")).to_have_count(24)
    for route in ["view=clips", "view=cards&view=cards"]:
        assert page.request.get(base + "/api/movies?" + route).status == 400
    for endpoint in ["", "?since=2020", "?official=1", "?onlyClips=1"]:
        if endpoint:
            page.goto(base + "/movies/" + endpoint)
            expect(find("#results .card")).to_have_count(24)
        all_ids = cards()
        for start in (24, 48):
            following = more(start)
            assert following and not set(all_ids).intersection(following)
            all_ids += following
            expect(find("#results .card")).to_have_count(len(all_ids))
            assert cards() == all_ids

    page.goto(base + "/movies/")
    expect(find("#results .card")).to_have_count(24)
    rejected = cards()[0]
    # New request from the same profile, without the client-side channel.
    assert page.request.post(base + "/api/movies/signals", data={"id": rejected, "weight": -1}).ok
    with page.expect_response(lambda r: "/api/movies?" in r.url and not page_query(r)) as refreshed:
        more(24)
    current = refreshed.value.json()
    assert len(current["items"]) == 24 and "showcase" in current
    expected = [m["id"] for m in current["items"]]
    page.wait_for_function(
        "keys=>JSON.stringify([...document.querySelectorAll('#results .card')].map(n=>n.dataset.id))===JSON.stringify(keys)",
        arg=expected,
    )
    assert rejected not in cards()
    expect(find("#more")).to_be_enabled()

    with page.expect_response(page_query) as res:
        find("#query").fill("Дюна")
    assert "showcase" not in res.value.json()
    expect(find("#suggestions [role=option]").first).to_be_visible()
    page.keyboard.press("Escape")
    assert not errors, errors
    page.screenshot(path=out / f"catalog-{width}.png")
    context.close()


with sync_playwright() as p:
    browser = launch(p)
    for size in [(1365, 900), (390, 844)]:
        check(browser, *size)
    browser.close()
    print(
        "OK: projected catalog, changing profiles, chronological limits, playable and official lanes, hints"
    )
