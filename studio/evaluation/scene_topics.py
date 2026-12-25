"""Cross-film, cross-view topic agreement on Condensed Movies metadata.

For each query and candidate, reserve one text as an imperfect label source.
The other text is the sole model input. No result here is a human judgement.
"""

import argparse
import csv
import json
import re
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import public_search as ps
from library.official import contexts

# Coarse English patterns, fixed before evaluating the test split. Use a cue
# only when at least ten gallery entries carry it. No annotation in this
# file is an input to the vectors or ranking service.
patterns = [
    r"brawl|duel|fight|kick|punch|battle|attack|wrestl|kung fu|hand.to.hand|versus|vs\b|boxing|knocks? (?:.* )?out|showdown|sword",
    r"murd(er|ering)|kill|death|dying|dies\b|dead|execut(e|ion)|strangl|assassinat|stabs?\b",
    r"shoo(ts?\b|ting|tout)|gun\b|rifle|sniper|firefight|bullets?|pistol",
    r"chase|pursu|outrun|pursuit|on the run|escap|flee|runs? away|on the lam|breaks? (?:.* )?free",
    r"jet\b|fly(ing)?\b|plane\b|helicopter|airport|aircraft|pilot|fl(ies|ight)\b|parachute",
    r"car(s)?\b|driv(er|ing|es?)|crash|truck|taxi|motorcycle|rac(e|ing)|speeding|automobile",
    r"train\b|rail(road|way)|subway",
    r"cop(s)?\b|officer|police|fbi|sheriff|arrest|detective|inspector|interrogat",
    r"jail|prison|inmate|convict|cell\b|behind bars",
    r"ste(al|aling|als)|stole|thie(f|ves)|heist|bank\b|rob(ber|s|\b|bing)|burgl",
    r"kidnap|abduct|hostage|ransom|captur|tied up",
    r"money|cash|million|dollar|rich\b|fortune",
    r"vampire|zombie|werewolf|undead|ghost|devil|demon|possess|haunt|evil spirit|monster",
    r"dragon|wizard|witch|mag(ic|ician)|fairy|princess|spell\b|supernatural|giant\b",
    r"space|alien|robot|android|time travel|time machine|planet|asteroid|lunar|moon\b|mars\b|galax|rocket\b",
    r"soldier|troop|army|war\b|military|marine(s)?\b|enemy line|platoon|sergeant|battlefield|navy|squadron",
    r"bomb|blast|explod|explosi|blows? up|fire\b|burn(s|ing)\b|flame",
    r"water|ocean|swim|shark|waves?\b|drown|sea\b|river|fish\b|boat|ship\b|submarine|lake\b",
    r"pet\b|dog\b|pupp(y|ies)|cat\b|kitten|horse|elephant|animal|bird\b|wolf\b|bear\b|lion\b|monkey|ape\b|dinosaur",
    r"danc|sing\b|sings?\b|singing|stage\b|music|song|performance|band\b|guitar|piano|concert",
    r"kiss|making out|mak(es?|ing) love|intimat|romanc|romantic|fall(s|ing)? in love|confess(es)? .*love",
    r"wedding|marr(y|iage|ies|ied)|husband|wife\b|propos(e|al)|bride|groom|fianc",
    r"date\b|boyfriend|girlfriend|breaks? up|dating|flirt|seduc|dinner",
    r"dad\b|mom\b|mother|daughter|son\b|father|parents?\b|grandpa|grandma|family|brother|sister",
    r"baby|child|kids?\b|boy\b|girl\b|babies|pregnan|birth",
    r"rescu|sav(es?|ing)\b|protect|to safety",
    r"party|wasted|drunk|alcohol|beer|drinks?\b|bar\b|club\b",
    r"school|class\b|student|teacher|college|principal|university",
    r"football|baseball|basketball|coach|soccer|touchdown|match\b|game\b|champion|team\b|scor(e|ing)",
    r"food\b|breakfast|meal|cook|restaurant|dinner|eat(s|ing)?\b|kitchen|lunch",
    r"doctor|hospital|sick|nurse|surgery|operation\b|patient|surgeon|medical|illness",
    r"court|trial|attorney|testif|lawyer|judge\b|jury|guilty|witness",
    r"drug(s)?\b|high\b|marijuana|cocaine|weed\b|heroin|deal(er|ing)\b",
    r"job\b|boss\b|interview|work\b|offic(e|es)\b|hire|hired|fired\b|employee",
    r"phone|call(s|ing)?\b|voicemail|telephone|letter\b|answering machine",
    r"lies?\b|betray|explains?\b|confess|secret|truth|truthful|admit|reveal",
]
rx = [re.compile(r"\b(?:" + p + r")", re.I) for p in patterns]


def labels(texts):
    return np.array([[int(p.search(t) is not None) for p in rx] for t in texts], dtype="f")


def unit(x):
    return x / np.maximum(np.linalg.norm(x, axis=1)[:, None], 1.0e-12)


def prepare(metadata, library, catalog, fold):
    def read(name):
        with (catalog / (name + ".csv")).open(encoding="utf8", newline="") as stream:
            yield from csv.DictReader(stream)

    groups = {r["movieId"]: r["genres"].split("|") for f in ("movies", "extras") for r in read(f)}
    mapping = {r["movieId"]: "tt" + r["imdbId"].zfill(7) for r in read("links") if r["imdbId"]}
    split = {row["imdbid"]: row["split"] for row in contexts.read(metadata, "split.csv")}
    source = {r["videoid"]: r for r in contexts.read(metadata, "descriptions.csv")}
    masked = json.loads((library / "official/contexts.json").read_bytes())
    _, data, checks = ps.source(library)
    if (
        contexts.prepare(metadata, catalog / "links.csv", library / "official") != masked
        or masked != checks
    ):
        raise ValueError("The catalogue does not match the provided texts")
    allowed = []
    for row in data:
        key = row["id"]
        if key not in source or not row["fields"]["caption"]:
            continue
        imdb = source[key]["imdbid"]
        if imdb != mapping.get(row["group"]):
            raise ValueError("Mismatched reference")
        if split[imdb] in ("train", fold):
            allowed.append((row, source[key]["description"], split[imdb]))
    films = np.array([int(r["group"]) for r, _, _ in allowed])
    gallery = np.array([label == "train" for _, _, label in allowed])
    if set(films[gallery]) & set(films[~gallery]) or not gallery.any() or gallery.all():
        raise ValueError("Need disjoint films in both partitions")
    texts = [[r["fields"]["caption"] for r, _, _ in allowed], [d for _, d, _ in allowed]]
    neutral = [[masked[r["id"]][i] for r, _, _ in allowed] for i in range(2)]
    dimensions = sorted(set(t for values in groups.values() for t in values if not t.startswith("(")))
    genre = unit(np.array([[t in groups[str(k)] for t in dimensions] for k in films], np.float32))
    return gallery, films, texts, neutral, genre


def encode(model, source, masked, gallery):
    values = {}

    def embed(texts):
        for t in dict.fromkeys(texts):
            if t and t not in values:
                values[t] = model.raw(t)
        center = ps.mean(values, [t for t, ok in zip(texts, gallery) if ok and t])
        return np.stack(
            [
                ps.representation(values[t], center) if t else np.zeros(ps.WIDTH, np.float32)
                for t in texts
            ]
        )

    raw, clean = embed(source), embed(masked)
    empty = ~clean.any(1)
    clean[empty] = raw[empty]
    return unit(raw), unit(clean)


def agreement(hidden, train, films, inputs):
    # Restrict labels, not the ranking pool. An unlabelled retrieved
    # candidate remains a miss. Keep only the first result per other film.
    cues = labels(hidden)
    cues = cues[:, cues[train].sum(0) >= 10]
    q = (~train) & (cues.sum(1) > 0) & (cues.sum(1) <= 3)
    if not q.any():
        raise ValueError("No eligible references")
    groups, keys = np.unique(films[q], return_inverse=True)
    expected = cues[q] @ cues[train].T > 0
    gallery = films[train]
    result = {"queries": int(q.sum()), "sources": len(groups), "cues": cues.shape[1]}
    values = {}
    for label, embedding in inputs.items():
        sim = embedding[q] @ embedding[train].T
        ranking = np.argsort(-sim, axis=1, kind="stable")
        results = []
        for i, row in enumerate(ranking):
            seen = set()
            matches = []
            for j in row:
                if gallery[j] not in seen:
                    seen.add(gallery[j])
                    matches.append(expected[i, j])
                    if len(seen) == 3:
                        break
            results.append((matches[0], any(matches), np.mean(matches)))
        values[label] = np.array(results, float)
        result[label] = dict(
            zip(("hit1", "hit3", "precision3"), values[label].mean(0).round(6).tolist())
        )
    generator = np.random.default_rng(441)
    for name in ("neutral", "withGenres"):
        diff = values[name] - values["raw"]
        clusters = np.zeros((len(groups), 3))
        np.add.at(clusters, keys, diff)
        counts = np.bincount(keys)
        replicas = []
        for _ in range(40):
            boot = generator.integers(0, len(groups), size=(100, len(groups)))
            replicas.append(clusters[boot].sum(1) / counts[boot].sum(1)[:, None])
        ci = np.quantile(np.vstack(replicas), [0.025, 0.975], axis=0).T
        result[name]["delta95"] = dict(zip(("hit1", "hit3", "precision3"), ci.round(6).tolist()))
    return result


def run(metadata, library, catalog, fold):
    gallery, films, texts, neutral, genre = prepare(metadata, library, catalog, fold)
    model = ps.encoders()
    print(
        json.dumps(
            {
                "fold": fold,
                "gallery": int(gallery.sum()),
                "candidates": int(np.unique(films[gallery]).size),
            }
        ),
        flush=True,
    )
    for i, name in enumerate(("title", "summary")):
        raw, clean = encode(model, texts[i], neutral[i], gallery)
        # Normalize only the features available in this ablation. No graph
        # nor action cue from the other view is used here.
        mixed = np.hstack([clean * np.float32(0.92**0.5), genre * np.float32(0.08**0.5)])
        stats = agreement(
            texts[1 - i], gallery, films, {"raw": raw, "neutral": clean, "withGenres": mixed}
        )
        print(json.dumps(dict(input=name, **stats)), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("metadata", type=Path)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("--library", type=Path, default=ROOT / "library")
    parser.add_argument("--fold", choices=("val", "test"), default="val")
    opts = parser.parse_args()
    run(opts.metadata, opts.library, opts.catalog, opts.fold)
