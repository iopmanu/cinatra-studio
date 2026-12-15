"""End-to-end AI cuts, subtitle edits and editing rollback on a local demonstration instance."""
import csv
import json

from playwright.sync_api import sync_playwright

from common import arguments, launch

base, out = arguments()
checks = []
errors = []
events = []
drafts = []


def check(name, condition):
    assert condition, name
    print("PASS", name, flush=True)
    checks.append(name)


def record(request):
    if request.url.endswith("/api/events"):
        events.append(request.post_data_json)
    if request.url.endswith("/draft"):
        drafts.append(request.post_data_json)


with sync_playwright() as playwright:
    browser = launch(playwright)
    page = browser.new_page(viewport={"width": 1440, "height": 940})
    page.set_default_timeout(12000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("request", record)

    def screen(name):
        page.screenshot(path=out / ("draft-" + name + ".png"))

    def viewports(name):
        for width, height in [(1440, 940), (1280, 720), (900, 650), (760, 960),
                              (390, 844), (360, 780), (320, 680)]:
            page.set_viewport_size({"width": width, "height": height})
            no_overflow = page.evaluate("""['draft','draftForm','draftResult','draftCards'].every(id=>{
                const el = document.getElementById(id);
                return el.scrollWidth <= el.clientWidth;
            }) && document.body.scrollWidth <= innerWidth""")
            assert no_overflow, (name, width)
            if width in [390, 1440]:
                screen(f"{name}-{width}")
        page.set_viewport_size({"width": 1440, "height": 940})
        check(name + " fits seven viewports", True)

    def close(selector):
        page.keyboard.press("Escape")
        page.wait_for_selector(selector, state="hidden")

    def generate(button="#makeDraft"):
        with page.expect_response("**/api/jobs/*/draft") as response:
            page.click(button)
        data = response.value.json()
        assert response.value.ok, data
        page.wait_for_selector('#draft[aria-busy=false] #draftCards article')
        assert page.locator("#draftCards article").count() == len(data["items"]) == 3
        return data["items"]

    def ids(items):
        return [item["id"] for item in items]

    def cuts():
        return page.locator("#cutList li").evaluate_all("(rows)=>rows.map(r=>r.dataset.id)")

    def download(button):
        with page.expect_download() as download_event:
            page.click(button)
        return download_event.value.path()

    def attach(filename, text):
        page.set_input_files("#draftCaptions", {"name": filename, "mimeType": "text/plain",
                                              "buffer": text.encode("utf-8")})
        page.wait_for_selector('#draft[aria-busy=false] #captionDetails')

    page.goto(base + "/?job=demo&draft=1&query=сияние")
    page.wait_for_selector("#draft[open]")
    check("Deep link opens setup only", page.input_value("#draftQuery") == "сияние" and not drafts)
    page.wait_for_selector("#draftStills img", state="visible")
    viewports("settings")
    page.fill("#draftSeconds", "61")
    page.click("#makeDraft")
    check("Invalid duration rejected locally", page.is_visible("#draftStatus.error") and not drafts)
    page.click('#draftLength [data-sec="10"]')
    items = generate()
    check("Topic matching and exact duration", any(item["match"] for item in items)
          and sum(item["outMs"] - item["inMs"] for item in items) == 10000)
    viewports("suggestions")
    page.click("#draftPlayAll")
    page.wait_for_selector('#draftCards article:nth-child(2) [aria-pressed=true].draft-play')
    page.click("#draftPlayAll")
    page.locator(".draft-lock").first.click()
    page.locator(".draft-lock").nth(2).click()
    before = ids(items)
    replaced = generate("#draftCards article:nth-child(2) .draft-replace")
    check("Replace preserves the other two scenes", before[1] not in ids(replaced)
          and {before[0], before[2]} <= set(ids(replaced)))
    again = generate("#rerollDraft")
    check("Reroll retains pins", {before[0], before[2]} <= set(ids(again)) and ids(again) != ids(replaced))
    page.click('#draftCards .draft-lock[aria-pressed=false]')
    check("All pinned blocks replacement", page.is_disabled("#rerollDraft"))
    page.click("#draftSettings")
    page.fill("#draftSeconds", "60")
    page.fill("#draftQuery", "несуществующий термин")
    page.click('#draftStyle [data-style="dynamic"]')
    changed = generate()
    warning = page.inner_text("#draftWarning").lower()
    check("Settings preserve pins, explain absent matches and short sources",
          ids(changed) == ids(again) and "совпаден" in warning and "короче" in warning)
    screen("short")
    close("#draft")
    check("No auto-selection or watch events", page.is_disabled("#save") and not events)

    for item in ["c07", "c12"]:
        with page.expect_response("**/api/events"):
            page.click(".mark[data-id=" + item + "]")
    page.click("#composePromo")
    page.click('#cutList [data-id=c12] .cut-up')
    page.fill("#cutIn", "56.425")
    page.press("#cutIn", "Enter")
    page.fill("#cutOut", "58.120")
    page.press("#cutOut", "Enter")
    close("#promo")
    page.click("#createDraft")
    page.click("#applyDraft")
    close("#confirm")
    check("Decline keeps the proposal and the current montage", page.is_visible("#draft")
          and page.evaluate("JSON.parse(sessionStorage.getItem('promo/demo'))[0].inMs") == 1425)
    page.click("#applyDraft")
    page.click("#accept")
    page.wait_for_selector("#promo[open]")
    check("Explicit apply opens montage", cuts() == ids(changed) and len(events) == 2)
    page.click("#undoDraft")
    page.click("#accept")
    page.wait_for_selector('#promo[open] #cutList li:first-child[data-id=c12]')
    check("Undo restores manual order and both bounds", cuts() == ["c12", "c07"]
          and page.input_value("#cutIn") == "56.425" and page.input_value("#cutOut") == "58.120")
    close("#promo")
    page.click("#filmStrip [data-id=sintel]")
    page.wait_for_selector("#filmStrip [data-id=sintel][aria-pressed=true]")
    page.click("#createDraft")
    check("No draft leakage to a different movie", page.is_visible("#draftForm")
          and not page.input_value("#draftQuery") and not page.is_visible("#captionDetails"))
    page.locator("#draftTopics button").first.click()
    check("Suggestions omit scene numbers", page.input_value("#draftQuery")
          and not page.input_value("#draftQuery")[0].isdigit())
    attach("test.vtt", "WEBVTT\n\n00:06.200 --> 00:08.700\nНеверное слово\n")
    page.click("#captionEditor summary")
    caption = "Утренняя ярмарка"
    page.locator("#captionRows textarea").first.fill(caption)
    page.click("#clearCaptions")
    close("#confirm")
    page.set_input_files("#draftCaptions", {"name":"replace.srt","mimeType":"text/plain",
                        "buffer":b"1\n00:00:01,000 --> 00:00:02,000\nOther\n"})
    page.wait_for_selector("#confirm[open]")
    close("#confirm")
    check("Cancel clear and replace preserves unsaved caption edits",
          page.locator("#captionRows textarea").first.input_value()==caption)
    page.locator("#captionRows button").first.click()
    srt = download("#downloadCaptions").read_text(encoding="utf-8")
    check("VTT corrections included in SRT", caption in srt and "00:00:06,200 --> 00:00:08,700" in srt)
    page.fill("#draftSeconds", "8,5")
    page.click('#draftStyle [data-style="calm"]')
    by_phrase = generate()
    check("Find a corrected phrase in the right scene",
          any(item["id"] == "c02" and item["excerpt"] == caption for item in by_phrase)
          and drafts[-1]["autoSpeech"] is False and drafts[-1]["targetMs"] == 8500 and drafts[-1]["style"] == "calm")
    check("No transcript in browser storage", caption not in page.evaluate(
        "JSON.stringify([localStorage, sessionStorage])"))
    page.click("#applyDraft")
    page.wait_for_selector("#promo[open]")
    timed = download("#promoSrt").read_text(encoding="utf-8")
    check("Promo SRT keeps the edited text and uses the new timeline", caption in timed
          and "00:00:06,200 --> 00:00:08,700" not in timed)
    with download("#promoCsv").open() as csv_file:
        rows = list(csv.DictReader(csv_file))
    check("Actual montage CSV preserves requested duration", [r["clip_id"] for r in rows] == ids(by_phrase)
          and sum(round((float(r["end_sec"]) - float(r["start_sec"])) * 1000) for r in rows) == 8500)
    close("#promo")
    page.click("#createDraft")
    page.click("#draftSettings")
    page.click("#clearCaptions")
    check("Removing captions clears their text", page.locator("#captionRows textarea").count() == 0)
    attach("test.srt", srt)
    check("SRT accepted", page.locator("#captionRows textarea").first.input_value() == caption)
    close("#draft")

    speech = page.request.get(base + "/api/health").json().get("speech")
    if speech and page.locator("#filmStrip [data-id=orbit]").count():
        page.goto(base + "/?job=orbit&draft=1&query=Луна")
        page.wait_for_selector("#transcribe:visible")
        with page.expect_response("**/api/jobs/orbit/transcribe", timeout=155000) as response:
            page.click("#transcribe")
        assert response.value.ok, response.value.status
        page.wait_for_selector("#captionDetails:visible")
        page.click("#captionEditor summary")
        check("Speech produced editable cues", page.locator("#captionRows textarea").count() > 0)
        page.locator("#captionEditor").scroll_into_view_if_needed()
        screen("recognition")
        spoken = generate()
        check("Auto cue margin enabled and suggestions include an excerpt", drafts[-1]["autoSpeech"] and any(item["excerpt"] for item in spoken))
        screen("spoken")
        if page.locator("#captionRows textarea").count() >= 6:
            page.click("#draftSettings")
            corrected = "Даже ночью по огням легко узнать долину Нила."
            page.locator("#captionRows textarea").nth(5).fill(corrected)
            page.click("#transcribe")
            page.wait_for_selector("#confirm[open]")
            close("#confirm")
            check("Re-running speech protects unsaved corrections",
                  page.locator("#captionRows textarea").nth(5).input_value()==corrected)
            page.fill("#draftQuery", "Нила")
            check("Corrected speech exports to SRT", corrected in download("#downloadCaptions").read_text(encoding="utf-8"))
            updated = generate()
            check("Corrected speech is searchable and retains the safety margin",
                  drafts[-1]["autoSpeech"] and any("Нила" in item["excerpt"] for item in updated))
            screen("corrected")
        close("#draft")

    page.goto(base + "/?training=1&draft=1")
    page.wait_for_selector(".mark")
    check("Training mode does not expose server-generated drafts", page.is_hidden("#createDraft")
          and page.is_hidden("#draft"))
    check("No uncaught script errors", not errors)
    (out / "draft-report.json").write_text(json.dumps({"checks": checks}, indent=2) + "\n", encoding="utf-8")
    browser.close()
