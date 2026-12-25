"""Prepare offline texts for recommendations from another scene.

Derived from Condensed Movies, Max Bain, Arsha Nagrani, Andrew Brown,
Andrew Zisserman (2020), CC BY 4.0. See README.md for provenance and edits.
Reads only local metadata. No frames, audio tracks, profiles or query logs.
"""

import argparse
import ast
import collections
import csv
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIGESTS = {
    "descriptions.csv": "e8eb9eba5f482108b93f812198f988c82c31b704afa413dbd861edc76b5f949e",
    "split.csv": "9892b7a62a985c00b090f7ce4aa2f65129dd2fe948a3a9f553a1ce109b19c935",
    "casts.csv": "1a526076a06c0195f6aec21ada5c6d08e99b917e770def83be1184050e39b84d",
}


def read(folder, name):
    file = folder / name
    if hashlib.sha256(file.read_bytes()).hexdigest() != DIGESTS[name]:
        raise ValueError(f"Unexpected source version for {name}")
    with file.open(encoding="utf8", newline="") as stream:
        yield from csv.DictReader(stream)


WORD = re.compile(r"[A-Za-zÀ-ÿ]+(?:['’-][a-z]+)?")
# Preserve roles and frequent common words even if someone in a film bears that name.
KEEP = set(
    """
agent alien america american angel army assassin attack baby bad behind big black blood
blue born boy boyfriend bride brother captain car chase chief child christmas city clip
club dad dark day death detective devil doctor dr dragon earth east english escape ever
face family father fear fight fire first football free get girl girlfriend glass god got
grandma green groom gun hand happy hero hit home inside job journey justice kid killing
king knight lady last law life little lost love magic man master men miss mister mom momma
monster mother movie mr ms mum mummy mama papa daddy music new night north officer old on park partner party
people play police president prince prison professor queen red road robot run scene school
sergeant sex sister soldier someone son spy stand star state summer survival sword train
truck uncle walk wanted war water well west white wife win woman world york
""".split()
)


def characters(folder):
    records = {r["imdbid"]: r["split"] for r in read(folder, "split.csv")}
    names = collections.defaultdict(set)
    freq = Counter()
    big = Counter()
    small = Counter()
    actors = set()
    for r in read(folder, "casts.csv"):
        k = r["imdbid"]
        if len(r["cast"]) > 10000:
            raise ValueError()
        if not r["cast"].strip():
            continue
        data = ast.literal_eval(r["cast"])
        # Full actor credits are particularly common in distributor-supplied captions.
        # Never learn a corpus-wide list from the evaluation movies.
        if records[k] == "train":
            actors.update(a for a in data if re.fullmatch(r"[A-Z][a-z]{2,} [A-Z][a-zA-Z]{2,}", a))
        for v in data.values():
            if not isinstance(v, str):
                continue
            for word in WORD.findall(v):
                if not word[0].isupper() or len(word) < 3:
                    continue
                w = word.lower().split("'")[0]
                if w in KEEP:
                    continue
                names[k].add(w)
        if records[k] == "train":
            freq.update(names[k])
    for r in read(folder, "descriptions.csv"):
        if records[r["imdbid"]] != "train":
            continue
        for word in WORD.findall(r["description"]):
            w = word.lower().split("'")[0]
            if len(w) > 2 and w not in KEEP:
                (big if word[0].isupper() else small)[w] += 1
    # Disambiguate name fragments such as words seen in ordinary lowercase usage.
    ordinary = {k for k, v in small.items() if v >= 4 and big[k] < 4 * v}
    for k, v in names.items():
        v.difference_update(ordinary)
    known = {
        k
        for k in freq
        if big[k] + freq[k] >= 6 and small[k] == 0 and big[k] >= 1 and big[k] >= freq[k] / 6
    }
    return names, known, actors


def clean(text, chars, common, actors):
    text = re.sub(r"\b(?:feat\.?|featuring|starring)\s+.*$", "", text, flags=re.I)
    text = re.sub(r"\s*\([^()]{1,90}\)\s*$", "", text)
    text = re.sub(r"\s+(?:official |full |movie |extended )?(?:clip|scene)\s*$", "", text, flags=re.I)
    text = re.sub(
        r"\b[A-Z][a-z]{2,} [A-Z][a-zA-Z]{2,}\b", lambda m: " @ " if m[0] in actors else m[0], text
    )
    # Two-word proper names followed by a verb, e.g. a character who escapes.
    text = re.sub(
        r"^([A-Z][a-z]{2,}) ([A-Z][a-z]{2,}) (?=(?:Tries|Attempts|Refuses|Plans|Wants|Decides|Starts|Escapes|Gets|Runs|Fights|Learns|Finds|Kidnaps|Rescues|Meets|Returns|Reveals|Saves|Kills|Joins|Wins|Loses|Attacks|Faces)\b)",
        lambda m: m[0] if m[1].lower() in KEEP | {"the", "mrs", "how"} or m[2].lower() in KEEP else "@ ",
        text,
    )

    def mask(m):
        word = m.group().split("'")[0].split("’")[0]
        w = word.lower()
        return (
            " @ " if (w in chars or w in common and word[0].isupper()) and w not in KEEP else m.group()
        )

    raw = WORD.sub(mask, text)
    raw = re.sub(r"(@\s*)+", "@ ", raw)
    s = re.sub(r"\s+([,.!?])", r"\1", raw)
    s = re.sub(r"\b(?:vs\.?|versus)(?=\s|$)", "fights", s, flags=re.I)
    s = re.sub(
        r"\b(agent|captain|general|officer|uncle|aunt|doctor|professor)\s+@", r"\1", s, flags=re.I
    )
    s = re.sub(r"\b(dr|mr|ms|mrs)\.?\s+@", "@", s, flags=re.I)
    s = re.sub(
        r"@\s+[A-Z][a-z]{3,}(?=\s+(?:Tries|Attempts|Refuses|Plans|Wants|Decides|Starts|Escapes|Gets|Runs|Fights|Learns|Finds)\b)",
        "@",
        s,
    )
    content = WORD.findall(s.replace("@", ""))
    if all(
        w.lower()
        in "scene movie official full someone trailer clip film extended part the a an and or for of one with on about that in your were this vs to it like comes meets meet up are is as out only new asks discovers by here tells off has from back s well all so gets finds than away every".split()
        for w in content
    ):
        return ""
    return " ".join(s.replace("@", "someone").split())


# For terse headings *without* a supplied summary, emphasize an explicit
# action over a rare name or object. Do not infer an action from a genre.
# These cues stay out of literal search, translations and evaluation labels.
CUES = [
    (
        r"outruns?|outrunning|pursues?|pursuing|chases?|chasing",
        "A chase. Someone is pursued and tries to escape.",
    ),
    (r"escapes?|escaping|flees?|fleeing|on the run", "An escape from danger."),
    (r"rescues?|rescuing|to the rescue", "A rescue, saving someone from danger."),
    (r"shoot[ -]?out|gunfight|firefight", "A gun battle."),
    (r"duels?|fights?|brawl|showdown|boxing", "A fight between opponents."),
    (r"kidnaps?|kidnapped|kidnapping|abducts?|abduction", "Someone is taken captive."),
    (r"bank robbery|heist|robberies|break-in", "A theft, stealing something."),
    (r"kiss(?:es)?|kissing|first kiss|falls? in love", "A romantic encounter."),
]
ACTION = [(re.compile(r"\b(?:" + terms + r")\b", re.I), value) for terms, value in CUES]


def expand(brief, story):
    if story or not brief or len(brief.split()) > 10:
        return brief
    for pattern, phrase in ACTION:
        if pattern.search(brief):
            return brief.rstrip(".") + ". " + phrase
    return brief


def prepare(folder, links_file, library=HERE):
    names, common, actors = characters(folder)
    with links_file.open(encoding="utf8", newline="") as stream:
        links = {
            r["movieId"]: "tt" + r["imdbId"].zfill(7) for r in csv.DictReader(stream) if r["imdbId"]
        }
    stories = {r["videoid"]: r for r in read(folder, "descriptions.csv")}
    src = json.loads((library.parent / "official-scenes.json").read_bytes())
    desc = json.loads((library / "descriptions.json").read_bytes())["entries"]
    result = {}
    for row in src:
        key = row["videoId"]
        movie = links[row["movieId"]]
        story = stories.get(key)
        if story and story["imdbid"] != movie:
            raise ValueError(f"Film mismatch for {key}")
        if key in result:
            raise ValueError(f"Duplicate scene {key}")
        chars = names.get(movie, set())
        values = [desc[key][1], story["description"] if story else ""]
        brief, summary = (clean(t, chars, common, actors) for t in values)
        result[key] = [expand(brief, summary), summary]
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("metadata", type=Path, help="Condensed Movies data/metadata directory")
    parser.add_argument("links", type=Path, help="Extended MovieLens links.csv")
    parser.add_argument("--out", type=Path, default=HERE / "contexts.json")
    args = parser.parse_args()
    data = prepare(args.metadata, args.links)
    args.out.write_text(
        "{\n"
        + ",\n".join(
            json.dumps(k) + ":" + json.dumps(v, ensure_ascii=False, separators=(",", ":"))
            for k, v in data.items()
        )
        + "\n}\n",
        encoding="utf8",
    )
    print(
        f"{sum(bool(c or d) for c, d in data.values())}/{len(data)} contexts, {sum(bool(d) for c, d in data.values())} with summaries"
    )
