"""Editorial review, first ten and protected exclusions. Use an isolated local QA instance."""
import csv
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
if urlsplit(base).port in (None, 3000):
    raise SystemExit("Use a separate QA instance with the example catalogue.")
events, errors, drafts = [], [], []


def record(request):
    if request.url.endswith("/api/events"):
        events.append(request.post_data_json)
    if request.url.endswith("/draft"):
        drafts.append(request.post_data_json)


def check(name, ok):
    assert ok, name
    print("PASS", name, flush=True)


with sync_playwright() as p:
    browser = launch(p)
    page = browser.new_page(viewport={"width": 1366, "height": 900})
    page.set_default_timeout(11000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("request", record)

    def fit(dialog, name):
        for width, height in [(320, 668), (375, 780), (744, 820), (1366, 900)]:
            page.set_viewport_size({"width": width, "height": height})
            assert page.locator(dialog).evaluate(
                "node=>node.scrollWidth<=node.clientWidth+1 && document.body.scrollWidth<=innerWidth"), (width, name)
            if width in (375, 1366):
                page.screenshot(path=out/f"{name}-{width}.png")
        check(name + " fits 320 to 1366", True)

    def download():
        with page.expect_download() as link:
            page.click("#reviewCsv")
        with link.value.path().open(encoding="utf-8-sig") as file:
            return list(csv.DictReader(file))

    def close(dialog):
        page.keyboard.press("Escape")
        page.wait_for_selector(dialog, state="hidden")

    def active():
        return page.locator("#list .active").get_attribute("data-id")

    def jump(cid):
        page.click("#reviewOpen")
        page.click(f'#reviewList [data-id="{cid}"]')
        assert active() == cid

    def decline(code):
        page.click("#reject")
        page.click(f'#declineReasons [data-reason="{code}"]')

    def draft(button):
        with page.expect_response("**/api/jobs/*/draft") as res:
            page.click(button)
        assert res.value.ok, res.value.text()[:250]
        page.wait_for_selector("#draft[aria-busy=false] #draftCards article")
        return [c["id"] for c in res.value.json()["items"]]

    page.goto(base + "/?job=sintel")
    page.wait_for_selector("#reviewTools:visible")
    ids = [c["id"] for c in page.request.get(base + "/api/jobs/sintel/clips?mode=editor").json()["clips"]]
    assert len(ids) > 10 and active() == ids[0]
    fit(".stage", "editor")
    page.click("#reviewAdvance")
    check("One click goes to the next item", active() == ids[1])
    jump(ids[0])
    page.click("#contextOpen")
    check("Only adjacent proposals are offered on samples",
          "пропуски" in page.inner_text("#contextMessage") and not page.is_visible("#contextPick"))
    src = page.locator("#contextVideo").get_attribute("src")
    page.click("#contextBefore" if page.is_enabled("#contextBefore") else "#contextAfter")
    check("Adjacent preview is distinct", page.locator("#contextVideo").get_attribute("src") != src)
    fit("#viewContext", "context")
    close("#viewContext")
    page.click("#reject")
    fit("#decline", "decline")
    page.click('[data-reason="context"]')
    check("Decision marks list and timeline",
          "Нужен контекст" == page.inner_text("#list .active .skip-reason")
          and page.locator("#timeline .skipped").count() == 1)
    decline("spoiler")
    page.reload()
    expect(page.locator("#reviewNotice")).to_contain_text("Спойлер")
    page.click("#reviewOpen")
    page.click("#reviewNone")
    rows = download()
    check("No suitable scene is an outcome, never fabricated negative judgments",
          len(rows) == len(ids) and all(r["outcome"] == "none_usable" for r in rows)
          and rows[0]["reason_code"] == "spoiler" and rows[0]["decision"] == "declined"
          and all(r["decision"] == "pending" for r in rows[1:]))
    page.click("#reviewNext")
    check("Next takes the best undecided clip without playback or taste events",
          not events and active() == ids[1] and page.locator("#video").evaluate("v=>v.paused"))
    page.click("#choose")
    check("Selection is protected from accidental rejection", page.is_disabled("#reject"))
    page.click("#time")
    jump(ids[11])
    decline("quality")
    page.click("#reviewOpen")
    fit("#reviewSheet", "decisions")
    rows = download()
    check("Sorting, paging and reload preserve AI order, summary and original decisions",
          ids == [r["clip_id"] for r in rows] and f"3/{len(ids)}" in page.text_content("#reviewOpen")
          and "решений 2 из 10" in page.inner_text("#reviewTop")
          and rows[1]["decision"] == "selected" and rows[11]["reason_code"] == "quality"
          and rows[11]["ai_rank"] == "12" and all(r["outcome"] == "selection" for r in rows)
          and page.is_disabled("#reviewNone") and not page.is_visible("#reviewOutcome"))
    close("#reviewSheet")
    page.click("#restoreDecision")
    check("Undo removes exactly one rejection",
          page.locator("#timeline .skipped").count() == 1 and not page.is_visible("#reviewNotice"))
    page.click("#createDraft")
    first = draft("#makeDraft")
    check("Only skipped IDs sent to the new draft", drafts[-1]["excluded"] == [ids[0]]
          and ids[0] not in first and "spoiler" not in str(drafts[-1]))
    page.click(".draft-lock >> nth=0")
    close("#draft")
    jump(first[0] if first[0] != ids[1] else first[1])
    skipped = active()
    decline("speech")
    page.click("#createDraft")
    check("Stale proposal cannot reapply a rejected scene", page.is_visible("#draftForm"))
    second = draft("#makeDraft")
    third = draft("#rerollDraft")
    check("Persistent decisions survive rerolls", {ids[0], skipped}.isdisjoint(second+third))
    close("#draft")
    jump(ids[0])
    page.click("#choose")
    check("Manual choice overrides rejection", not page.is_visible("#reviewNotice"))
    page.click("#feed")
    page.wait_for_selector("#personal:visible")
    check("Personal preview has no editorial controls", not page.is_visible("#reviewTools"))
    page.click("#feed")
    page.wait_for_selector("#reviewTools:visible")
    check("Returning to edit restores decisions", page.locator("#timeline .skipped").count() == 1)
    page.goto(base + "/?job=open-bunny-12")
    page.wait_for_selector("#reviewTools:visible")
    check("Per-job state", page.inner_text("#total") == "3" and "0/3" in page.text_content("#reviewOpen"))
    decline("topic")
    count = len(drafts)
    page.click("#createDraft")
    page.click("#makeDraft")
    expect(page.locator("#draftStatus")).to_contain_text("Верните")
    check("Never backfill a blocked scene when fewer than three remain", len(drafts) == count)
    close("#draft")
    page.goto(base + "/?training=1")
    page.wait_for_selector("#list article")
    check("No editorial state leaked into training", not page.is_visible("#reviewTools"))
    check("Only explicit additions changed viewer history",
          [e["type"] for e in events] == ["select", "select"])
    check("No uncaught browser errors", not errors)
    browser.close()
