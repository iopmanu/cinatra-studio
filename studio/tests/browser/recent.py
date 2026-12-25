"""Recent releases, provider isolation, per-title choices and direct links on a local QA deployment."""

from urllib.parse import urlsplit
import re

from common import arguments, launch
from playwright.sync_api import sync_playwright, expect


base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a disposable test instance with the full directory")
errors = []
external = []
cinema = base + "/feed/cinema.html"
api = base + "/api/feed/cinema?limit=9"
recent = api + "&since=2020"


def local(r):
    if r.request.url.startswith(base + "/"):
        r.continue_()
        return
    info = urlsplit(r.request.url)
    external.append(info.netloc)
    if (
        info.netloc != "i.ytimg.com"
        or r.request.resource_type != "image"
        or not re.fullmatch(r"/vi/[A-Za-z0-9_-]{11}/(?:mq|hq)default.jpg", info.path)
    ):
        errors.append("Unexpected external resource")
    r.abort()


def view(browser):
    ctx = browser.new_context(viewport={"width": 1360, "height": 820}, reduced_motion="reduce")
    ctx.set_default_timeout(18000)
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    return ctx, page


def layout(page, name):
    for width in (1360, 390, 320):
        page.set_viewport_size({"width": width, "height": 830})
        page.wait_for_timeout(150)
        assert page.evaluate("""()=>[...document.querySelectorAll('html,dialog[open],#coverage,.controls,.official-list')]
        .every(x=>x.scrollWidth<=x.clientWidth+1)"""), (width, name)
        page.screenshot(path=out / f"{name}-{width}.png")


def shown(page):
    return page.locator("[data-movie]").evaluate_all("els=>els.map(e=>e.dataset.movie)")


def profile(browser, votes):
    ctx, page = view(browser)
    req = ctx.request
    assert req.post(base + "/api/feed/favorites", data={"ids": votes}).ok
    endpoint = base + "/api/movies/274053/clips"
    declared = req.get(endpoint + "?mode=popular").json()["official"]
    personal = req.get(endpoint).json()["official"]
    source = [x["videoId"] for x in declared]
    ranks = [x["videoId"] for x in personal]
    assert len(source) > 2 and sorted(source) == sorted(ranks) and source != ranks
    assert all(x["site"] == "rt" for x in personal)
    page.goto(base + "/movies/?since=2020&official=1&movie=274053")
    links = page.locator(".official-release")
    expect(links).to_have_count(len(ranks))
    head = links.first
    expect(head).to_have_attribute(
        "href", "https://www.rottentomatoes.com/m/top_gun_maverick/videos/" + ranks[0]
    )
    expect(head).to_have_attribute("target", "_blank")
    expect(head).to_contain_text(personal[0]["name"])
    assert {"noopener", "noreferrer"} <= set(head.get_attribute("rel").split())
    assert not links.locator("img").count()
    assert not page.locator(".other-scenes").count()
    page.locator(".official-heading button").click()
    assert links.evaluate_all("els=>els.map(a=>a.href.split('/').pop())") == source
    page.locator(".official-heading button").click()
    assert links.evaluate_all("els=>els.map(a=>a.href.split('/').pop())") == ranks
    if votes[0] == "2571":
        layout(page, "order")
    order = [m["id"] for m in req.get(recent).json()["items"]]
    ctx.close()
    return ranks[0], order


with sync_playwright() as p:
    b = launch(p)
    a, first = profile(b, ["2571", "79132"])
    z, second = profile(b, ["1721", "356"])
    assert a != z and first != second
    ctx, page = view(b)
    # These are distinct releases a year apart. Moving the article in a
    # catalog name must not associate Soul's links with The Soul.
    pixar = ctx.request.get(base + "/api/movies/225173/clips").json()["official"]
    other = ctx.request.get(base + "/api/movies/249222/clips").json()["official"]
    assert len(pixar) >= 5 and all(x["slug"] == "soul" for x in pixar)
    assert not {x["videoId"] for x in pixar}.intersection(x["videoId"] for x in other)
    with page.expect_response(recent) as first:
        page.goto(cinema + "?since=2020")
    body = first.value.json()
    assert body["scope"]["period"]["since"] == 2020 and body["page"]["total"] >= 226
    assert all(r["year"] >= 2020 for r in body["items"])
    assert body["scope"]["films"] == body["scope"]["period"]["excluded"] + body["page"]["total"]
    expect(page.locator("#recent")).to_be_checked()
    expect(page.locator("#recent")).to_be_enabled()
    link = page.locator("#current .primary")
    # The first eligible release can be from either directory. Check the exact
    # destination against the API and reject any externally supplied host.
    release = body["items"][0]["scenes"][0]
    if release.get("site") == "rt":
        assert re.fullmatch(r"[a-z0-9_-]{1,120}", release["slug"])
        assert re.fullmatch(r"[A-Za-z0-9_-]{12}", release["videoId"])
        expected = f"https://www.rottentomatoes.com/m/{release['slug']}/videos/{release['videoId']}"
        assert not page.locator("#current img").count()
    else:
        assert "site" not in release and re.fullmatch(r"[A-Za-z0-9_-]{11}", release["videoId"])
        expected = "https://www.youtube.com/watch?v=" + release["videoId"]
    expect(link).to_have_attribute("href", expected)
    expect(page.locator("#current .poster")).to_have_attribute("href", expected)
    before = set(shown(page))
    layout(page, "feed")
    with page.expect_response(lambda r: r.url.startswith(recent + "&cursor=")) as later:
        page.locator("#more").click()
    extra = later.value.json()["items"]
    assert extra and all(m["year"] >= 2020 and m["id"] not in before for m in extra)
    expect(page.locator("#recent")).to_be_enabled()
    assert len(shown(page)) == len(set(shown(page))) == len(before) + len(extra)
    first_id = page.locator("#current").get_attribute("data-movie")
    with page.expect_response(base + "/api/feed/cinema/hide"):
        page.locator("#current .less").click()
    with page.expect_response(api + "&unrated=1&since=2020") as changed:
        page.locator("#unrated").check()
    assert changed.value.ok and first_id not in shown(page)
    expect(page.locator("#recent")).to_be_checked()
    expect(page.locator("#recent")).to_be_enabled()
    page.route(api + "&unrated=1", lambda r: r.fulfill(status=503, json={"error": "offline"}), times=1)
    with page.expect_response(api + "&unrated=1"):
        page.locator("#recent").click()
    expect(page.locator("#recent")).to_be_checked()
    assert "since=2020" in page.url
    with page.expect_response(api + "&unrated=1"):
        page.locator("#recent").click()
    expect(page.locator("#recent")).not_to_be_checked()
    assert "since=" not in page.url and first_id not in shown(page)
    ctx.close()
    ctx, page = view(b)
    page.goto(base + "/find.html?scope=cinema")
    # A fresh server can load the multilingual index on the first request.
    expect(page.locator("#directory")).to_have_attribute("aria-busy", "false", timeout=18000)
    box = page.locator("#description")
    box.fill("Погоня за Пингвином")
    with page.expect_response(base + "/api/search/directory") as response:
        box.press("Enter")
    match = response.value.json()["items"][0]
    assert match["movieId"] == "268642" and match["scene"]["videoId"] == "iCB4fZN04zPi"
    page.locator("#directory .release").first.click()
    target = page.locator("#details .official-release.matched")
    expect(target).to_have_attribute(
        "href", "https://www.rottentomatoes.com/m/the_batman/videos/iCB4fZN04zPi"
    )
    expect(target).to_be_focused()
    expect(target).to_be_in_viewport()
    page.reload()
    expect(target).to_be_focused()
    assert not errors, errors
    b.close()
    print(
        "PASS: recent pagination, combined filters, veto, two profiles, external link isolation and search"
    )
