"""Test two real Studio profiles and use a ranking fixture for UI edge cases."""
import json

from playwright.sync_api import expect, sync_playwright

from common import arguments, launch

base, out = arguments()
checks = []
errors = []


def check(name, ok):
    assert ok, name
    checks.append(name)
    print("PASS", name, flush=True)


def film_key(job):
    return ("movie:" + str(job["sourceId"]) if job.get("sourceId")
            else "file:" + (job.get("groupId") or job["id"]))


def live_profile(browser, name, liked_ids, watch_index):
    """Start with only movie votes. Then finish one clip of the same film in each profile."""
    context = browser.new_context(viewport={"width": 1440, "height": 980}, reduced_motion="reduce")
    page = context.new_page()
    page.set_default_timeout(20000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    clip_url = base + "/api/jobs/sintel/clips?mode=feed"
    signals = base + "/api/movies/signals"

    def ranking(button, stage):
        with page.expect_response(clip_url) as pending:
            page.click(button)
        response = pending.value
        assert response.ok, response.status
        data = response.json()
        # Each part is a tab. Python's stable sort preserves the response row for tied ranks.
        sources = sorted(data["sourceOrder"], key=lambda row: row["sourceRank"])
        assert len({s["jobId"] for s in sources}) == len(sources)
        scenes = data["clips"]
        focus = next(s for s in sources if s["jobId"] == "sintel")
        expect(page.locator("#filmReason")).to_have_text("№" + str(focus["sourceRank"]) + " для вас · " + focus["reason"])
        tabs = page.locator("#filmStrip [data-rank]").evaluate_all("""nodes => nodes.map(n =>
            [n.dataset.id, Number(n.dataset.rank), n.querySelector('img').getAttribute('src')])""")
        expect(page.locator("#video")).to_have_attribute("poster", focus["poster"])
        visible = []
        pages = 0
        while True:
            ids = page.locator("#list article").evaluate_all("nodes => nodes.map(n => n.dataset.id)")
            assert ids and len(visible) + len(ids) <= len(scenes), (name, stage, ids)
            visible.extend(ids)
            if page.is_disabled("#nextPage"):
                break
            page.click("#nextPage")
            pages += 1
        for _ in range(pages):
            page.click("#previous")
        check(f"{name} {stage}: server film ranks and artwork are visible",
              tabs == [[s["jobId"], s["sourceRank"], s["poster"]] for s in sources]
              and page.locator("#filmStrip [aria-pressed=true]").get_attribute("data-id") == "sintel")
        check(f"{name} {stage}: clip order, lead poster and player agree",
              visible == [c["id"] for c in scenes] and focus["clipId"] == scenes[0]["id"]
              and focus["poster"] == scenes[0]["poster"] == page.get_attribute("#video", "poster")
              and scenes[0]["src"] == page.get_attribute("#video", "src"))
        assert data["funnel"]["personalized"] and data["opinionCount"] == len(liked_ids)
        assert data["historyCount"] == (0 if stage == "votes" else 2)
        player = page.locator("#video")
        for _ in range(80):
            if player.evaluate("v => v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA"):
                break
            page.wait_for_timeout(100)
        assert player.evaluate("v => !v.error && v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA")
        page.wait_for_timeout(300)
        page.screenshot(path=out / f"studio-shelf-live-{name}-{stage}.png")
        return {"films": [s["jobId"] for s in sources], "sintelRank": focus["sourceRank"],
                "scenes": [c["id"] for c in scenes], "poster": focus["poster"]}

    try:
        for movie_id in liked_ids:
            assert context.request.post(signals, data={"id": movie_id, "weight": 1}).ok
        page.goto(base + "/?job=sintel")
        page.wait_for_selector(".mark")
        votes = ranking("#feed", "votes")
        seen = votes["scenes"][watch_index]
        for kind in ("open", "finish"):
            assert context.request.post(base + "/api/events",
                                        data={"jobId": "sintel", "clipId": seen, "type": kind}).ok
        watched = ranking("#rerank", "watched")
        check(f"{name}: all clips survive and the watched clip moves down after a refresh",
              sorted(watched["scenes"]) == sorted(votes["scenes"])
              and watched["scenes"].index(seen) > watch_index)
        check(f"{name}: poster changes exactly when the lead clip changes",
              (watched["scenes"][0] != votes["scenes"][0]) == (watched["poster"] != votes["poster"]))
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(200)
        check(f"{name}: active film fits the mobile shelf", page.evaluate("""() => {
            const shelf = document.getElementById('filmStrip');
            const active = shelf.querySelector('[aria-pressed=true]').getBoundingClientRect();
            const area = shelf.getBoundingClientRect();
            return document.body.scrollWidth <= innerWidth && active.left >= area.left-1 && active.right <= area.right+1;
        }"""))
        page.screenshot(path=out / f"studio-shelf-live-{name}-mobile.png")
        return {"name": name, "likedMovies": liked_ids, "votes": votes, "finished": seen, "watched": watched}
    finally:
        # This context is new and never inherits an existing viewer's cookies.
        assert context.request.delete(signals).ok
        context.close()


with sync_playwright() as p:
    browser = launch(p)
    animation = live_profile(browser, "animation", ["1", "3114", "364", "595"], 0)
    horror = live_profile(browser, "horror", ["593", "1258", "1219", "1974"], 1)
    check("Real movie votes change the shelf order before watching any scenes",
          set(animation["votes"]["films"]) == set(horror["votes"]["films"])
          and animation["votes"]["films"] != horror["votes"]["films"])
    # Two profiles can agree on the first scene and differ on every later position.
    check("Completing the top scene changes its artwork and different histories change scene order",
          animation["watched"]["poster"] != animation["votes"]["poster"]
          and animation["watched"]["scenes"] != horror["watched"]["scenes"])

    # A separate page with a controlled response covers API fallback, hidden films,
    # inaccessible uploads and editorial restoration regardless of the learned ranking.
    page = browser.new_page(viewport={"width": 1440, "height": 965}, reduced_motion="reduce")
    page.set_default_timeout(16000)
    page.on("pageerror", lambda e: errors.append(str(e)))
    samples = [j for j in page.request.get(base + "/api/jobs").json()["jobs"]
               if j["demo"] and j["status"] == "ready"]
    titles = [j for j in samples if not j.get("studioOnly")]
    neutral = [j for j in samples if j.get("studioOnly")]
    assert len(titles) > 2, "This scenario needs three or more demo titles"
    hidden_key = next(film_key(j) for j in titles if film_key(j) != film_key(titles[0]))
    hidden_ids = {j["id"] for j in titles if film_key(j) == hidden_key}
    private_id = "private-fixture"
    chosen = titles[0]["id"]
    variant = "first"
    expected = []
    lead = None

    def fixture(route):
        global expected, lead
        url = route.request.url
        response = route.fetch(url=url.replace("/" + private_id + "/", "/" + chosen + "/"))
        result = response.json()
        if url.endswith("/api/jobs"):
            result["jobs"].append({**titles[0], "demo": False, "id": private_id, "title": "Личный проект"})
        elif url.endswith("mode=feed"):
            result.pop("sourceOrder", None)
            if variant != "fallback":
                first = variant == "first"
                if first:
                    result["clips"].reverse()
                lead = result["clips"][0]
                # Deliberately interleave different films, rank all parts of each film equally,
                # and reverse tie order relative to the editorial list on refresh.
                keys = list(dict.fromkeys(map(film_key, titles)))
                ranks = {key: i for i, key in enumerate(keys[::-1] if first else keys, 1)}
                ranking = [{"jobId": j["id"], "sourceRank": ranks[film_key(j)], "reason": "По просмотрам",
                            "poster": lead["poster"] if j["id"] == chosen else "/media/" + j["id"] + "/c01.jpg"}
                           for j in (titles if first else titles[::-1])]
                result["sourceOrder"] = ranking + [
                    {"jobId": private_id, "sourceRank": 1, "poster": lead["poster"]}]
                result["hiddenFilms"] = [{"filmKey": hidden_key}] + ([] if first else
                                         [{"filmKey": film_key(j)} for j in neutral])
                expected = [r["jobId"] for r in sorted(ranking, key=lambda s: s["sourceRank"])
                            if r["jobId"] not in hidden_ids]
        route.fulfill(response=response, json=result)

    def tabs():
        return page.locator("#filmStrip button").evaluate_all("nodes => nodes.map(n=>n.dataset.id)")

    def saved():
        return page.evaluate("id=>sessionStorage.getItem('promo/'+id)", chosen)

    def current():
        return page.locator("#filmStrip [aria-pressed=true]")

    page.route("**/api/jobs", fixture)
    page.route("**/api/jobs/*/clips?mode=*", fixture)
    page.goto(base + "/?job=" + chosen)
    page.wait_for_selector(".mark")
    original = tabs()
    poster = current().locator("img").get_attribute("src")
    check("Editorial shelf starts in demo order", original == [j["id"] for j in samples]
          and page.is_hidden("#filmOrder"))
    page.locator(".mark").first.click()
    page.click("#composePromo")
    page.press("#startHandle", "ArrowRight")
    page.keyboard.press("Escape")
    edit = saved()
    assert edit and json.loads(edit)[0]["inMs"] == 100
    page.click("#feed")
    page.wait_for_selector("#filmOrder:visible")
    check("Ranked demos omit hidden films and private jobs, unranked Studio titles follow",
          tabs() == expected + [j["id"] for j in neutral] and hidden_ids.isdisjoint(tabs()))
    check("Active film stays selected, its lead scene matches the new poster",
          current().get_attribute("data-id") == chosen
          and current().locator("img").get_attribute("src") == lead["poster"]
          and page.locator("#list article").first.get_attribute("data-id") == lead["id"]
          and "По просмотрам" in page.inner_text("#filmReason"))
    check("Mode change preserves selection and exact trim", edit == saved() and page.is_enabled("#composePromo"))
    for width in (1440, 960, 760, 390, 320):
        page.set_viewport_size({"width": width, "height": 965})
        page.wait_for_timeout(120)
        assert page.evaluate("document.body.scrollWidth <= innerWidth"), width
        if width in (1440, 390):
            page.screenshot(path=out / f"studio-shelf-fixture-{width}.png")
    check("Shelf fits desktop and mobile", True)
    if page.is_visible("#filmFirst"):
        page.click("#filmFirst")
        check("Jump to first rank leaves project unchanged",
              page.locator("#filmStrip").evaluate("strip => strip.scrollLeft") < 1
              and current().get_attribute("data-id") == chosen)
    page.set_viewport_size({"width": 1440, "height": 965})
    variant = "reroll"
    page.click("#rerank")
    page.wait_for_selector('#filmStrip [aria-pressed=true][data-rank="1"]')
    check("Refresh reorders films and respects hidden Studio-only titles", tabs() == expected)
    page.click("#editor")
    page.wait_for_selector('#editor[aria-pressed=true]')
    check("Editor restores order, original artwork and the same edit",
          tabs() == original and current().locator("img").get_attribute("src") == poster and edit == saved()
          and page.is_hidden("#filmOrder") and page.is_hidden("#filmReason"))
    variant = "fallback"
    page.click("#feed")
    page.wait_for_selector('#feed[aria-pressed=true]')
    check("Older API keeps original shelf", tabs() == original and page.is_hidden("#filmOrder"))
    variant = "first"
    page.goto(base + "/?job=" + private_id)
    page.wait_for_selector(".mark")
    page.click("#feed")
    page.wait_for_selector("#filmOrder:visible")
    check("A private upload remains open without becoming a demo tab",
          page.inner_text("#title") == "Личный проект" and private_id not in tabs() and current().count() == 0)
    page.goto(base + "/?training=1")
    page.wait_for_selector(".mark")
    check("Training remains editorial with no personalised controls",
          all(page.is_hidden(sel) for sel in ("#filmShelf", "#filmOrder", "#feed")))
    check("No browser exceptions", not errors)
    report = {"checks": checks, "profiles": [animation, horror]}
    (out / "studio-shelf-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    browser.close()
