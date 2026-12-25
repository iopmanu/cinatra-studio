"""First visible UI on a dedicated local Studio with a full library and warm workers.

Each run starts from a clean browser context. Remote cover images are aborted.
Time starts at navigation, or at form submission for the universal search.
"""
import argparse
import json
from math import ceil
import os
import sys

from playwright.sync_api import sync_playwright

ROUTES = {
    "home": ("/feed/", "visible('#current .less') && count('#grid button') === 8"),
    "films": ("/movies/", "visible('#results .card-main') && count('#results .card-main') === 24"),
    "editor": ("/", "visible('#video') && video('#video') && count('#list > *') > 0"),
    "player": ("/feed/?play=1", "visible('#feed .card .play-overlay') && visible('#feed[aria-busy=false]')"),
    "search": ("/find.html?scope=all", """
        /дюна/i.test(document.querySelector('#titles .title-card')?.textContent || '') &&
        ['titles','publishers','playable'].every(id => {
            const hits = document.querySelector('#'+id+' .hits');
            return hits.getAttribute('aria-busy') === 'false' && hits.childElementCount === 4;
        })
    """),
}

MEASURE = """start => new Promise((resolve,reject)=>{
    const count = s => document.querySelectorAll(s).length;
    const visible = s => !!document.querySelector(s)?.getClientRects().length;
    const video = s => document.querySelector(s)?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    const tick = () => {
        if (performance.now() - start > 15000) return reject(new Error('Missing UI for '+location.pathname));
        if (visible('#findScenes') && (CONDITION)) {
            requestAnimationFrame(() => resolve(Math.round((performance.now() - start) * 10) / 10));
        } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
})"""


def measure(browser, base, width, name):
    path, ready = ROUTES[name]
    ctx = browser.new_context(viewport={"width": width, "height": 844 if width < 800 else 900},
                              reduced_motion="reduce", service_workers="block")
    errors = []
    try:
        page = ctx.new_page()
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base + "/") else r.abort())
        page.goto(base + path, wait_until="domcontentloaded", timeout=15000)
        start = 0
        if name == "search":
            # Exclude the default recommendations from the timing for an explicit query.
            page.wait_for_selector('#titles .hits[aria-busy=false] .title-card')
            page.locator("#description").fill("Дюна")
            start = page.evaluate("""() => {
              const start = performance.now();
              document.getElementById('search').requestSubmit();
              return start;
            }""")
        ms = page.evaluate(MEASURE.replace("CONDITION", ready), start)
        result = {name: ms}
        if name == "player":
            # The application deliberately waits for a gesture before fetching video bytes.
            button = page.locator("#feed .card .play-overlay").first
            button.evaluate("""button => {
              const video = button.parentElement.querySelector('video');
              if (video.hasAttribute('src')) throw new Error('Unexpected autoplay');
              video.muted = true;
              window.firstFrame = new Promise((resolve, reject) => {
                button.addEventListener('click', () => {
                  const t0 = performance.now();
                  const timeout = setTimeout(() => reject(new Error('No decoded frame')), 10000);
                  video.requestVideoFrameCallback(() => {
                    clearTimeout(timeout);
                    resolve(Math.round((performance.now() - t0) * 10) / 10);
                  });
                }, {capture:true, once:true});
              });
            }""")
            button.click()
            result["firstFrame"] = page.evaluate("window.firstFrame")
        if errors:
            raise ValueError((name, width, errors))
        if page.evaluate("document.documentElement.scrollWidth > innerWidth+1"):
            raise ValueError(("Page overflows", name, width))
        return result
    finally:
        ctx.close()


def catalog_images(browser, origin, width):
    """Count local JPEG responses before scrolling and after reaching the final preview."""
    ctx = browser.new_context(viewport={"width": width, "height": 844 if width < 800 else 900},
                              reduced_motion="reduce", service_workers="block")
    try:
        page = ctx.new_page()
        page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(origin + "/") else r.abort())
        page.goto(origin + "/movies/", wait_until="domcontentloaded")
        page.wait_for_selector("#results .card-main")
        page.wait_for_load_state("networkidle", timeout=15000)

        def read():
            return page.evaluate("""() => {
              const local = performance.getEntriesByType('resource').filter(entry =>
                entry.name.startsWith(location.origin + '/media/') && entry.name.endsWith('.jpg'));
              const thumbs = [...document.querySelectorAll('#previews img')];
              return {
                count: local.length,
                bytes: local.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
                thumbs: thumbs.length,
                loaded: thumbs.filter(img => img.naturalWidth > 0).length
              };
            }""")

        start = read()
        if start["thumbs"] < 1:
            raise ValueError("No local previews installed")
        last = page.locator("#previews img").last
        last.scroll_into_view_if_needed()
        last.evaluate("img => img.decode()")
        page.wait_for_load_state("networkidle", timeout=15000)
        return {"start": start, "end": read()}
    finally:
        ctx.close()


def summary(values):
    ordered = sorted(values)
    return {"p50": ordered[ceil(len(values) / 2) - 1], "p95": ordered[ceil(len(values) * .95) - 1],
            "ms": values}


def run(browser, base, sizes, repeats):
    output = {}
    for width in sizes:
        timings = {k: [] for k in [*ROUTES, "firstFrame"]}
        for turn in range(repeats + 1):
            for name in (ROUTES if turn % 2 else reversed(ROUTES)):
                samples = measure(browser, base, width, name)
                if turn:
                    for key, ms in samples.items():
                        timings[key].append(ms)
            print(width, turn, file=sys.stderr, flush=True)
        output[width] = {k: summary(v) for k, v in timings.items()}
    images = {width: catalog_images(browser, base, width) for width in sorted(set(sizes) | {820})}
    return {"browser": browser.version, "trialsPerView": repeats, "externalImages": False,
            "results": output, "catalogImages": images}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("port", type=int)
    p.add_argument("--widths", nargs="+", type=int, default=[390, 1440])
    p.add_argument("--repeats", type=int, default=30)
    args = p.parse_args()
    if not 3000 < args.port < 65536 or not 1 <= args.repeats <= 500 or min(args.widths) < 320:
        p.error("Use a disposable port above 3000, at least one repeat and widths from 320px")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        try:
            print(json.dumps(run(browser, f"http://127.0.0.1:{args.port}", args.widths, args.repeats), indent=2))
        finally:
            browser.close()
