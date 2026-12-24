"""Exercise a long authorized, silent video on an isolated local QA instance."""
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
source = Path(os.environ.get("AUTHORIZED_VIDEO", "")).resolve()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Start a separate QA instance with a 60s publication delay.")
if not source.is_file() or source.stat().st_size <= 80*1024**2:
    raise SystemExit("Set AUTHORIZED_VIDEO to an authorized, silent video over 80 MiB and 10 min.")


def probe(file):
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
        "-of", "json", str(file)]))


metadata = probe(source)
duration = float(metadata["format"]["duration"])
assert duration > 600 and {s["codec_type"] for s in metadata["streams"]} == {"video"}
checks, errors, puts, posts = [], [], [], []


def check(name, value):
    assert value, name
    checks.append(name)
    print("PASS", name, flush=True)


with sync_playwright() as p:
    browser = launch(p)
    owner = browser.new_context(viewport={"width": 1366, "height": 900})
    viewer = browser.new_context()
    page = owner.new_page()
    page.set_default_timeout(15000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    job_id = None

    def interrupt(route):
        request = route.request
        if request.method == "PUT":
            puts.append(request.headers["content-range"])
            if len(puts) == 1:
                # Drop the response after storage. The retry must be idempotent.
                res = route.fetch()
                assert res.ok
                info = res.json()
                assert viewer.request.delete(request.url).status == 404
                assert viewer.request.post(base + "/api/jobs", data={"uploadId": info["id"]}).status == 404
                route.abort()
                return
        elif request.method == "POST":
            posts.append(request.post_data_json["uploadId"])
            if len(posts) == 1:
                assert route.fetch().ok
                route.abort()
                return
        route.continue_()

    page.route("**/api/uploads/*", interrupt)
    page.route("**/api/jobs", interrupt)
    started = time.monotonic()
    try:
        page.goto(base + "/?upload=1&movie=123")
        page.wait_for_selector("#linked:visible")
        page.fill("#name", "Рабочая копия")
        page.set_input_files("#file", str(source))
        with page.expect_response(lambda r: r.request.method == "POST" and r.url == base + "/api/jobs",
                                  timeout=180000) as upload:
            page.click("#submit")
        assert upload.value.ok, upload.value.status
        job_id = upload.value.json()["id"]
        assert re.fullmatch(r"[a-z0-9-]+", job_id)
        path = base + "/api/jobs/" + job_id
        check("Retried only the lost chunk, then committed the same transfer twice",
              puts[0] == puts[1] and len(set(puts)) == len(puts)-1 and posts == [job_id, job_id])
        page.wait_for_selector('#sharePanel[data-state="private"]:visible', timeout=900000)
        elapsed = time.monotonic()-started
        info = owner.request.get(path).json()
        assert info["publication"]["delayMs"] == 60000
        jobs = owner.request.get(base + "/api/jobs").json()["jobs"]
        check("One private upload after lost acknowledgments",
              sum(j["id"] == job_id for j in jobs) == 1 and viewer.request.get(path).status == 404)
        ranked = owner.request.get(path + "/clips?mode=editor").json()["clips"]
        clips = sorted(ranked, key=lambda clip: clip["start"])
        check("Absolute timecodes span a full film without overlaps",
              4 <= len(clips) <= 24 and all(0 <= c["score"] <= 1 for c in clips)
              and all(0 <= c["start"] < c["end"] <= duration+.1 for c in clips)
              and all(a["end"] <= b["start"] for a, b in zip(clips, clips[1:]))
              and clips[0]["start"] < duration/3 and clips[-1]["start"] > duration*2/3)
        print(f'{elapsed:.2f}s from submit to {len(clips)} proposals, '
              f'{clips[0]["start"]:.2f}–{clips[-1]["end"]:.2f}s', flush=True)
        for width in [360, 1366]:
            page.set_viewport_size({"width": width, "height": 900})
            assert page.evaluate("document.body.scrollWidth<=innerWidth"), width
            page.screenshot(path=out/f"editor-{width}.png")
        check("Only the owner has a check for this source",
              info["sourceCheck"]["size"] == source.stat().st_size and len(info["sourceCheck"]["checksum"]) == 64)
        count = len(puts)
        page.click("#contextOpen")
        page.wait_for_selector("#contextNavigation:visible")
        player = page.locator("#contextVideo")
        check("The retained File opens at the original time without uploading again",
              player.evaluate("v=>v.src.startsWith('blob:')") and
              abs(player.evaluate("v=>v.currentTime")-max(0, ranked[0]["start"]-5)) < .08)
        for control, second in (("contextFocus", ranked[0]["start"]), ("contextAfter", ranked[0]["end"]),
                                ("contextBefore", max(0, ranked[0]["start"]-5))):
            if page.locator("#"+control).is_enabled():
                page.click("#"+control)
                check(control, abs(player.evaluate("v=>v.currentTime")-second) < .08)
        page.screenshot(path=out/"context.png")
        page.click("#viewContext .primary")
        expect(player).not_to_have_attribute("src", re.compile(".+"))
        page.reload()
        page.click("#contextOpen")
        page.wait_for_selector("#contextPick:visible")
        # Same length, same name, different last byte. An initial block check is insufficient.
        chooser = page.locator("#contextFile")
        chooser.evaluate("input=>{window.pick=input.onchange; input.onchange=null;}")
        chooser.set_input_files(str(source))
        chooser.evaluate("""async input=>{
          const file=input.files[0], bytes=new Uint8Array(await file.slice(-1).arrayBuffer());
          bytes[0]^=1;
          const other=new File([file.slice(0,-1),bytes],file.name,{type:file.type});
          const data=new DataTransfer();
          data.items.add(other);
          input.files=data.files;
          input.onchange=window.pick;
          delete window.pick;
          await input.onchange();
        }""")
        check("A different last byte fails even when the name and length match",
              "отличается" in page.inner_text("#contextMessage") and not player.get_attribute("src"))
        chooser.set_input_files(str(source))
        page.wait_for_selector("#contextNavigation:visible")
        check("Reattach after reload is entirely local", count == len(puts) and len(posts) == 2
              and player.evaluate("v=>v.src.startsWith('blob:')"))
        page.click("#detach")
        check("Detaching removes the playback URL", not player.get_attribute("src"))
        page.click("#viewContext .primary")
        chosen = []
        for i in range(3):
            mark = page.locator("#list .mark").nth(i)
            chosen.append(mark.get_attribute("data-id"))
            mark.click()
        page.click("#shareShortcut")
        check("Exactly three selected clips in preview", page.locator("#shareList button").count() == 3)
        page.fill("#shareTitle", "Три фрагмента")
        page.check("#shareConsent")
        before = time.monotonic()
        with page.expect_response("**/publication") as response:
            page.click("#publish")
        assert response.value.ok
        pub = response.value.json()["publication"]
        assert pub["state"] == "pending" and set(pub["clipIds"]) == set(chosen)
        def access(cid):
            return viewer.request.head(f"{base}/media/{job_id}/{cid}.mp4").status
        check("No early access", all(access(cid) == 404 for cid in chosen))

        locked = clips[-1]
        result = owner.request.post(path + "/draft", data={
            "targetMs": 10000, "locked": [locked["id"]], "query": "финал",
            "cues": [{"startMs": round(locked["start"]*1000), "endMs": round(locked["end"]*1000),
                      "text": "финал"}]})
        assert result.ok, result.text()[:300]
        draft = result.json()
        check("Java locks a late clip with an absolute caption",
              draft["engine"] == "cinatra-core/draft-v1" and draft["matched"] and draft["durationMs"] == 10000
              and len(draft["items"]) == 3 and locked["id"] in {c["id"] for c in draft["items"]})
        promo = owner.request.post(path + "/promo", data={"cuts": draft["items"]}, timeout=120000)
        assert promo.ok, promo.text()[:300]
        movie = out/"draft.mp4"
        movie.write_bytes(promo.body())
        check("Rendered MP4 within 150 ms of the request", abs(float(probe(movie)["format"]["duration"])-10)<.15)
        page.reload()
        page.wait_for_selector('#sharePanel[data-state="live"]:visible', timeout=80000)
        check("Delay survived reload and only consented media is public",
              time.monotonic()-before >= 59.9 and all(access(c["id"]) == (200 if c["id"] in chosen else 404)
                                                       for c in clips))
        public = viewer.request.get(path + "/clips?mode=feed").json()
        check("Public clips carry no owner checksum or working title",
              len(public["clips"]) == 3 and info["sourceCheck"]["checksum"] not in json.dumps(public)
              and "sourceCheck" not in json.dumps(public) and info["title"] not in json.dumps(public, ensure_ascii=False)
              and viewer.request.get(path).status == 404)
        page.click("#unpublish")
        page.wait_for_selector('#sharePanel[data-state="private"]:visible')
        check("Revoke all three immediately", all(access(cid) == 404 for cid in chosen))
        check("No uncaught browser errors", not errors)
    finally:
        job_id = job_id or (posts[0] if posts else None)
        if job_id and re.fullmatch(r"[a-z0-9-]+", job_id):
            own = base + "/api/jobs/" + job_id
            owner.request.delete(own + "/publication")
            deadline = time.monotonic()+120
            while True:
                removed = owner.request.delete(own)
                if removed.status != 409 or time.monotonic() >= deadline:
                    break
                time.sleep(2)
            check("Cleaned up the test upload", removed.ok or removed.status == 404)
        browser.close()
