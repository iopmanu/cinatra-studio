"""The metadata validator must never attach an excerpt to a similarly named movie."""

import json
import unittest

from library.official.verify_scenes import RT, check_page, check_publisher, identity, scene_heading


class PublisherTest(unittest.TestCase):
    def test_film_title_is_separate_from_the_type_of_publication(self):
        film = "Interview with the Vampire: The Vampire Chronicles"
        self.assertTrue(scene_heading("Interview With The Vampire 4K | Sunlight | Movie Clip | Studio", film))
        self.assertTrue(scene_heading("A Film | Train Chase | Official Clip", "A Film"))
        for title in (
            "Interview with the Vampire | Cast Interview | Official Clip",
            "Interview with the Vampire | Behind the Scenes | Official Clip",
            "Interview with the Vampire | Official Trailer",
            "Interview with the Vampire | Clip Compilation",
            "Interview with the Vampire | Trailer | Movie Clip",
            "Interview with the Actor | Official Clip",
            "Interview with the Vampire | Cast Discussion",
        ):
            self.assertFalse(scene_heading(title, film), title)
        self.assertFalse(scene_heading("Interview With The Vampire | Movie Clip", "Different film"))

    def setUp(self):
        self.item = dict(
            site="rt",
            movieId="123",
            slug="soul",
            videoId="abcdefABCDEF",
            title="Soul: Movie Clip - Example",
            studio="Rotten Tomatoes",
        )
        self.path = "/m/soul/videos/abcdefABCDEF"
        self.record = dict(
            movieId="123",
            videoId="abcdefABCDEF",
            film="Soul",
            year=2020,
            checked="2026-11-08",
            url=RT + self.path,
            videoType="CLIP",
            durationSeconds=65,
            isRedBand=False,
            imdbId="tt0512345",
        )
        self.ids = {"123": {"imdbId": "0512345"}}

    def check(self, name="Soul", year=2020, item=None, record=None):
        check_publisher(
            {**self.item, **(item or {})},
            {**self.record, **(record or {})},
            {"123": (name, year)},
            self.ids,
        )

    def test_article_and_year_identity(self):
        self.assertEqual(identity("Soul, The"), identity("The Soul"))
        self.assertNotEqual(identity("Soul"), identity("The Soul"))
        self.check()
        self.check(year=2021)
        for name, year in (("Soul, The", 2021), ("The Soul", 2020), ("Soul", 2018), ("", 2020)):
            with self.subTest(name=name, year=year), self.assertRaises(ValueError):
                self.check(name, year)

    def test_alternate_publication_title_requires_every_field(self):
        title = "Soul (a.k.a. Soul 2020)"
        entry = dict(catalog=title, publisher="Soul", slug="soul", entity="Q123", imdbId="tt0512345", year=2020)
        args = self.item, self.record, {"123": (title, 2020)}, self.ids
        check_publisher(*args, {"123": entry})
        with self.assertRaises(ValueError):
            check_publisher(*args)
        for field, value in (
            ("entity", "123"), ("imdbId", "tt6666666"), ("publisher", "Soul, The"),
            ("slug", "another"), ("catalog", "Other"), ("year", 2019),
        ):
            with self.subTest(field=field), self.assertRaises(ValueError):
                check_publisher(*args, {"123": {**entry, field: value}})
        with self.assertRaises(ValueError):
            check_publisher(self.item, {**self.record, "year": 2021}, *args[2:], {"123": entry})

    def test_rejects_wrong_ids_unsafe_sources_and_other_types(self):
        for item in (
            {"slug": "../other"},
            {"videoId": "bad#path"},
            {"site": "custom"},
            {"title": "Soul: Movie Clip - Full Trailer"},
            {"title": "Other: Clip - Example"},
            {"title": "Soul: Behind the Scenes - Example"},
        ):
            with self.subTest(item=item), self.assertRaises(ValueError):
                self.check(item=item)
        for change in (
            dict(durationSeconds=350),
            dict(isRedBand=True),
            dict(imdbId="tt1234"),
            dict(movieId="42"),
            dict(videoId="ABCDEFabcdef"),
            dict(url=RT + self.path + "?other"),
            dict(videoType="TRAILER"),
            dict(film="The Soul"),
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.check(record=change)

    def test_page_requires_canonical_title_and_matching_structured_data(self):
        clip = dict(
            videoPageUrl=self.path,
            videoType="CLIP",
            isRedBand=False,
            title=self.item["title"],
            durationInSeconds=64.98,
        )
        film = {"@type": "Movie", "name": "Soul", "createdDate": "2020-10-11"}
        source = (
            f'<link rel="canonical" href="{RT}{self.path}">'
            f'<meta property="og:title" content="{self.item["title"]}">'
            f'<script type="application/ld+json">{json.dumps(film)}</script>'
            f'<script id="videos" type="application/json">{json.dumps([clip])}</script>'
        )
        check_page(self.item, self.record, source)
        for change in (
            ("2020", "2022"),
            ("soul/", "fake/"),
            ("CLIP", "TRAILER"),
            ("64.98", "10"),
            ("false", "true"),
            ("Movie Clip", "Preview"),
            (RT, RT + ".invalid"),
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_page(self.item, self.record, source.replace(*change))
