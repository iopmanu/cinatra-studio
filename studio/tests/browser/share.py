"""Publish only the explicitly authorized fixture on a local, isolated QA instance."""
import json
import os
from pathlib import Path
import re
import time

from playwright.sync_api import sync_playwright

from common import arguments, launch

base, out = arguments()
source = os.environ.get("AUTHORIZED_VIDEO")
if not source or not Path(source).is_file():
    raise SystemExit("Set AUTHORIZED_VIDEO to an authorized local video with at least two scenes.")
checks = []
errors = []
private_name = "Моя личная запись"
description = "Закрытое описание для монтажа"
title = "Путешествие с орбиты"


def check(name, value):
    assert value, name
    checks.append(name)
    print("PASS", name, flush=True)


with sync_playwright() as p:
    browser = launch(p)
    owner = browser.new_context(viewport={"width": 1440, "height": 980})
    viewer = browser.new_context()
    page = owner.new_page()
    page.set_default_timeout(14000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    job_id = None

    def shot(name):
        page.screenshot(path=out / ("share-" + name + ".png"))

    def visible_clips():
        feed = viewer.request.get(base + "/api/feed")
        assert feed.ok, feed.status
        return [c for c in feed.json()["clips"] if c["jobId"] == job_id]

    def state(name, timeout=14000):
        page.wait_for_selector(f'#sharePanel[data-state="{name}"]:visible', timeout=timeout)

    def fill_public():
        page.fill("#shareTitle", title)
        page.check("#shareConsent")
        with page.expect_response("**/publication") as response:
            page.click("#publish")
        assert response.value.ok, response.value.status
        return response.value.json()["publication"]

    def no_overflow():
        return page.evaluate("""() => document.body.scrollWidth <= innerWidth &&
            [...document.querySelectorAll('#sharePanel, #shareDialog[open], #shareList')].every(el =>
              el.scrollWidth <= el.clientWidth + 1)""")

    try:
        page.goto(base + "/?training=1&upload=1&movie=123")
        page.wait_for_selector(".mark")
        check("Training mode bypasses the publication and catalog upload paths",
              page.is_hidden("#sharePanel") and page.is_hidden("#uploader"))
        page.goto(base + "/?upload=1&movie=123")
        page.wait_for_selector("#linked:visible")
        check("Catalog upload opens with precisely MovieLens 123 selected",
              page.input_value("#source") == "123" and "№123" in page.inner_text("#linked"))
        check("No publication control on examples", page.is_hidden("#sharePanel"))
        shot("catalog")
        page.fill("#name", private_name)
        page.fill("#description", description)
        page.set_input_files("#file", source)
        with page.expect_response(lambda r: r.request.method == "POST" and r.url == base + "/api/jobs",
                                  timeout=180000) as upload:
            page.click("#submit")
        assert upload.value.ok, upload.value.status
        job_id = upload.value.json()["id"]
        assert re.fullmatch(r"[a-z0-9-]+", job_id)
        path = base + "/api/jobs/" + job_id
        state("private", 300000)
        info = owner.request.get(path).json()
        delay_ms = info["publication"]["delayMs"]
        check("Upload is private with its original MovieLens link",
              str(info["sourceId"]) == "123" and info["publication"]["state"] == "private"
              and not visible_clips() and viewer.request.get(path).status == 404)
        check("Owner sees an explicit selection prompt", page.inner_text("#shareOpen") == "Выбрать сцены")
        shot("private")
        page.click("#shareOpen")
        assert page.locator(".mark").count() > 1, "Fixture must produce at least two clips"
        check("CTA leads to selection without publishing",
              page.evaluate("document.activeElement.classList.contains('mark')") and page.is_hidden("#shareDialog"))
        selected = page.locator(".mark").first.get_attribute("data-id")
        unselected = page.locator(".mark").nth(1).get_attribute("data-id")
        media = base + "/media/" + job_id + "/"
        check("Private media unavailable to viewers", viewer.request.head(media + selected + ".mp4").status == 404)
        page.locator(".mark").first.click()
        page.click("#shareShortcut")
        check("Preview includes only the marked scene",
              page.locator("#shareList button").count() == 1
              and page.locator("#shareList button").first.get_attribute("data-id") == selected
              and page.get_attribute("#shareVideo", "src").endswith("/" + selected + ".mp4"))
        check("Public title and consent start blank",
              not page.input_value("#shareTitle") and not page.is_checked("#shareConsent") and page.is_disabled("#publish"))
        page.fill("#shareTitle", title)
        check("A public title alone cannot publish", page.is_disabled("#publish"))
        page.check("#shareConsent")
        page.fill("#shareTitle", "    ")
        check("A blank public title cannot publish", page.is_disabled("#publish"))
        page.fill("#shareTitle", title)
        page.click("#shareList button")
        player = page.locator("#shareVideo")
        for _ in range(100):
            if player.evaluate("v => v.currentTime > 0"):
                break
            page.wait_for_timeout(100)
        assert player.evaluate("v => v.currentTime > 0")
        player.evaluate("v => v.pause()")
        for width, height in [(1440, 980), (930, 700), (760, 800), (390, 844), (320, 693)]:
            page.set_viewport_size({"width": width, "height": height})
            assert no_overflow(), width
            if width in (1440, 390):
                shot("preview-" + str(width))
        check("Playable preview fits desktop and narrow phones", True)
        page.set_viewport_size({"width": 1440, "height": 980})
        page.click("#shareBack")
        page.click("#shareOpen")
        check("Closing preview discards consent", not page.is_checked("#shareConsent") and not page.input_value("#shareTitle"))
        first = fill_public()
        state("pending")
        check("Publication starts a server countdown",
              first["state"] == "pending" and first["clipIds"] == [selected] and "через" in page.inner_text("#shareTime"))
        check("Pending clip stays private", viewer.request.head(media + selected + ".mp4").status == 404)
        page.click("#unpublish")
        state("private")
        check("Pending publication can be cancelled",
              not visible_clips() and owner.request.get(path).json()["publication"]["state"] == "private")
        page.click("#shareOpen")
        fill_public()
        state("pending")
        shot("pending")
        page.reload()
        page.wait_for_selector("#sharePanel:is([data-state=pending],[data-state=live]):visible")
        check("Reload preserves the submitted publication", title in page.inner_text("#shareInfo"))
        state("live", delay_ms + 18000)
        shot("live")
        clips = visible_clips()
        check("Only the approved clip, public name and source link reach a different viewer",
              len(clips) == 1 and clips[0]["id"] == selected and clips[0]["jobTitle"] == title
              and str(clips[0]["movieId"]) == "123" and clips[0]["shared"]
              and all(text not in json.dumps(clips, ensure_ascii=False)
                      for text in (description, private_name, Path(source).name)))
        check("Public access never includes private clips or the editor",
              viewer.request.head(media + selected + ".mp4").ok
              and viewer.request.head(media + unselected + ".mp4").status == 404
              and viewer.request.head(media + unselected + ".jpg").status == 404
              and viewer.request.get(path).status == 404)
        page.click("#clear")
        page.reload()
        state("live")
        page.click("#shareOpen")
        check("Live preview remains fixed after editing selection and reloading",
              page.is_hidden("#shareForm") and page.locator("#shareList button").count() == 1
              and page.locator("#shareList button").first.get_attribute("data-id") == selected)
        page.click("#shareBack")
        page.click("#unpublish")
        state("private")
        check("Revoking publication removes both feed and direct playback access",
              not visible_clips() and viewer.request.head(media + selected + ".mp4").status == 404)
        hidden = owner.request.post(base + "/api/events", data={"jobId": job_id, "clipId": selected, "type": "dislike"})
        assert hidden.ok
        page.click("#feed")
        page.wait_for_selector("#confirm[open]")
        check("A hidden film offers an editor path", "скрыт" in page.inner_text("#question"))
        with page.expect_response("**/clips?mode=editor"):
            page.click("#accept")
        state("private")
        personal = owner.request.get(path + "/clips?mode=feed").json()
        check("Editing does not restore hidden films",
              not personal["clips"] and any(f["filmKey"] == "movie:123" for f in personal["hiddenFilms"]))
        owner.request.post(base + "/api/feed/restore", data={"filmKey": "movie:123"})
        check("No uncaught browser errors", not errors)
    finally:
        # Only the upload created in this isolated browser context may be removed.
        if job_id and re.fullmatch(r"[a-z0-9-]+", job_id):
            own_upload = base + "/api/jobs/" + job_id
            owner.request.delete(own_upload + "/publication")
            deadline = time.monotonic() + 120
            while True:
                removed = owner.request.delete(own_upload)
                if removed.status != 409 or time.monotonic() > deadline:
                    break
                time.sleep(2)
            check("Cleaned up the test upload", removed.ok or removed.status == 404)
        (out / "share-report.json").write_text(json.dumps({"checks": checks, "errors": errors},
                                                       indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        browser.close()
