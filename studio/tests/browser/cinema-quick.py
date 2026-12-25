"""Sub-second poster visits must not reappear or inflate the activity funnel."""

from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from common import arguments, launch

base, out = arguments()
if urlsplit(base).port not in range(3301, 3500):
    raise SystemExit("Use a disposable test Studio.")
feed = base + "/api/feed/cinema"
api = feed + "?limit=9"


def block_external(route):
    if route.request.url.startswith(base + "/"):
        route.continue_()
    else:
        route.abort()


def exercise(browser, width, height, hard):
    context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
    context.route("**/*", block_external)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(15000)
    # Freeze qualification, but keep the real visibility observer, local
    # storage, network, page navigation and acknowledgements in the loop.
    page.add_init_script("""(() => {
      const later=window.setTimeout.bind(window);
      window.setTimeout=(f,n,...args)=>later(f,n===1000?60000:n,...args);
    })()""")
    if hard:
        # A refresh can kill the first request. Hold it entirely until
        # navigation so the new page must replay it before fetching.
        page.add_init_script("""(() => {
          const send=window.fetch.bind(window);
          window.fetch=(url,options)=>{
            if (url==='/api/feed/cinema/visible' && !sessionStorage.getItem('held')) {
              sessionStorage.setItem('held',JSON.parse(options.body).display);
              return new Promise(()=>{});
            }
            return send(url,options);
          };
        })()""")
    with page.expect_response(api) as initial:
        page.goto(base + "/feed/cinema.html")
    rows = initial.value.json()["items"]
    card = page.locator("#current[data-movie]")
    expect(card).to_have_attribute("data-movie", rows[0]["id"])
    if hard:
        page.wait_for_function(
            "display=>sessionStorage.getItem('held')===display", arg=rows[0]["display"]
        )
    else:
        page.wait_for_function("""() => Array.from(document.querySelectorAll('[data-display]')).some(e=>
            e.matches('#current .poster') && e.getBoundingClientRect().top>=0)""")
    # Never count an off-screen prefetch, and do not wait for an impression.
    bounds = page.locator("#current .poster").bounding_box()
    assert (min(height, bounds["y"] + bounds["height"]) - bounds["y"]) / bounds["height"] >= .58
    assert page.locator("#grid .tile").last.bounding_box()["y"] >= height
    assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    with page.expect_response(api) as fresh:
        if hard:
            page.reload()
        else:
            page.locator("#reload").click()
    result = fresh.value.json()
    received = [m["id"] for m in result["items"]]
    assert rows[0]["id"] not in received and rows[-1]["id"] in received
    assert result["scope"]["seen"] >= 1
    assert result["page"]["total"] + result["scope"]["seen"] == initial.value.json()["page"]["total"]
    assert not context.request.get(feed + "/activity").json()["cinema"]["cards"]
    assert not context.request.get(base + "/api/feed/engagement").json()["impressions"]
    assert not errors, errors
    context.close()


with sync_playwright() as p:
    browser = launch(p)
    try:
        for w, h in ((320, 568), (390, 820), (568, 320), (640, 360), (844, 390), (1340, 820)):
            for hard in (False, True):
                exercise(browser, w, h, hard)
    finally:
        browser.close()
print("PASS immediate refresh and interrupted delivery, unseen tile retained, no false engagement")
