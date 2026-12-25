"""Cross-film scene exploration without starting playback or changing a vote."""

from urllib.parse import urlsplit, parse_qs

from common import arguments, launch
from playwright.sync_api import expect, sync_playwright

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use an isolated test server with the context index")
errors = []
route = base + "/api/search/directory"
path = base + "/find.html?scope=cinema"
matrix = "3rgBRG31Qa0"
url = path + "&reference=" + matrix
source = base + "/movies/?official=1&movie=2571&scene=" + matrix


def local(r):
    if r.request.url.startswith(base + "/"):
        r.continue_()
    else:
        if urlsplit(r.request.url).netloc != "i.ytimg.com" or r.request.resource_type != "image":
            errors.append("Unexpected external request")
        r.abort()


def layout(suffix):
    for width in [1366, 1160, 960, 720, 515, 391, 320]:
        page.set_viewport_size({"width": width, "height": 860})
        assert not page.evaluate("document.documentElement.scrollWidth>innerWidth"), (width, suffix)
        if width in (1366, 391):
            page.screenshot(path=out / f"{suffix}-{width}.png")
    page.set_viewport_size({"width": 1366, "height": 860})


def ids():
    return [
        parse_qs(urlsplit(href).query)["movie"][0]
        for href in page.locator("#directory .release").evaluate_all("rows => rows.map(row=>row.href)")
    ]


with sync_playwright() as p:
    browser = launch(p)
    ctx = browser.new_context(viewport={"width": 1366, "height": 860}, reduced_motion="reduce")
    ctx.set_default_timeout(15000)
    ctx.route("**/*", local)
    page = ctx.new_page()
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    find = page.locator
    page.goto(base + "/feed/cinema.html")
    link = find("#current .related-scenes")
    expect(find("#current .primary")).to_be_visible()
    tabs = find("#current .scene-tabs button")
    # A title consisting only of a character name can have no context.
    # Changing tabs must remove the previous action or update its reference.
    checked = set()
    for i in range(max(tabs.count(),1)):
        if i:
            tabs.nth(i).click()
        if not link.count():
            continue
        reference = parse_qs(urlsplit(link.get_attribute("href")).query)["reference"][0]
        assert reference not in checked and reference in find("#current .primary").get_attribute("href")
        checked.add(reference)
    assert checked
    expect(link).to_be_visible()
    link.scroll_into_view_if_needed()
    layout("cinema")
    page.goto(source)
    selected = find(".official-release.matched")
    expect(selected).to_be_focused()
    link = find(".release-row:has(.matched) .related-scenes")
    expect(link).to_have_attribute("href", url[len(base) :])
    layout("detail")
    with page.expect_response(route) as direct:
        link.click()
    assert direct.value.ok
    data = direct.value.json()
    assert data["anchor"]["scene"]["videoId"] == matrix
    assert direct.value.request.post_data_json == {"reference": matrix, "limit": 8}
    assert page.url == url
    expect(find("#anchor")).to_contain_text("Нео")
    expect(find("#anchor")).to_have_attribute("href", source[len(base) :])
    expect(find("#modes")).to_be_hidden()
    expect(find("#rules")).to_be_hidden()
    releases = find("#directory .release")
    expect(releases).to_have_count(8)
    first = ids()
    layout("similar")
    find("#moreScenes").click()
    expect(releases.nth(8)).to_be_focused()
    items = ids()
    assert first == items[:8] and len(items) == len(set(items)) and "2571" not in items
    page.reload()
    expect(releases).to_have_count(8)
    assert first == ids()
    other = ctx.new_page()
    other.on("pageerror", lambda exc: errors.append(str(exc)))
    other.goto(releases.first.evaluate("a=>a.href"))
    expect(other.locator(".official-release.matched")).to_be_focused()
    with page.expect_response(route) as change:
        other.locator("#details .ratings .negative").click()
        page.bring_to_front()
    assert change.value.ok
    expect(find("#directory")).to_have_attribute("aria-busy", "false")
    assert first[0] not in ids()
    other.goto(source)
    expect(other.locator(".official-release.matched")).to_be_focused()
    with page.expect_response(route) as unavailable:
        other.locator("#details .ratings .negative").click()
        page.bring_to_front()
    assert unavailable.value.status == 404
    expect(find("#anchor")).to_be_hidden()
    expect(releases).to_have_count(0)
    expect(find("#reason")).to_contain_text("подборка недоступна")
    find("#description").fill("Дюна")
    find("#description").press("Enter")
    expect(releases.first).to_be_visible()
    assert page.url == path
    expect(find("#title")).to_have_text("Поиск сцен")
    expect(find("#literal")).to_be_visible()
    expect(find("#modes")).to_be_visible()
    page.goto(path + "&reference=other-xx-id")
    expect(find("#reason")).to_contain_text("подборка недоступна")
    find("#local").click()
    expect(find("#results article")).to_have_count(18)
    expect(find("#anchor")).to_be_hidden()
    assert not errors, errors
    browser.close()
