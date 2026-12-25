"""Pack official title semantics into a small table for the generic profile search graph.

Only publisher-supplied text and durations are processed. No videos or individual
preferences are required. Run with the pinned CPU dependencies from requirements.txt.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import html
import json
import re
import unicodedata
from collections import defaultdict
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

ROOT = Path(__file__).resolve().parent
ENCODER = "Xenova/bge-small-en-v1.5"
REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3"
FILES = {
    "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
    "model_quantized.onnx": "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
}


def plain(text):
    clean = (
        unicodedata.normalize("NFKD", text)
        .casefold()
        .replace("&", " and ")
        .replace(" blvd.", " boulevard")
        .replace(" ii:", " 2:")
    )
    clean = re.sub(r"\b(?:a|an|the|movie)\b", "", clean)
    return re.sub("[^a-z0-9]", "", clean)


def caption(title, studio, movie):
    text = (
        html.unescape(title)
        .replace("’", "'")
        .replace("‘", "'")
        .replace("“", '"')
        .replace("”", '"')
        .replace("–", "-")
        .replace("—", "-")
    )
    text = re.sub(r"\s+", " ", text)
    # Numbered publisher cuts have a known order. Extract the action before
    # erasing dates or part numbers, so alternate film names and sequel numbers
    # cannot outrank a real caption. Retain the original title in the directory.
    for pattern in (
        r"\(\d{1,2}/\d{1,2}\) (?:Movie )?Clip - (.+?) \((?:19|20)\d\d\)(?: HD| 4K|\s*\| Movieclips)?$",
        r"\((?:19|20)\d\d\) - (.+?) Scene \(\d{1,2}/\d{1,2}\)(?:\s*\| Movieclips)?$",
    ):
        match = re.search(pattern, text, flags=re.I)
        if match:
            text = match.group(1).strip()
            break
    # Normalize publisher boilerplate, leaving the original official title intact in the directory.
    text = re.sub(
        r"\((?:19|20)\d\d(?: Movie)?\)|\(\d{1,2}/\d{1,2}\)|\[?\b(?:1080p|4K|HD|UHD|HDR|remastered)\b\]?",
        " ",
        text,
        flags=re.I,
    )
    text = re.sub(
        r"\b(?:\d{1,2}(?:th|st|nd|rd) Anniversary|Theatrical Version|Full HD|in theatres now)\b",
        "",
        text,
        flags=re.I,
    )
    text = re.sub(
        r"\s+(?:[|-]\s*)?(?:Warner Bros\..*|Universal Pictures.*|Movieclips.*|Fandango.*|Paramount Movies.*|Rotten Tomatoes.*)$",
        "",
        text,
        flags=re.I,
    )
    # Common formats are <movie> | <scene> | <publisher> and <scene> | <movie> | Official Clip.
    text = re.sub(r"(?i)\(\s*(?:full scene|movie clip|redband|4k)?\s*\)|\bin\s+(?:4K|HDR)\b", "", text)
    text = re.sub(r"(?i)\s+-\s+([^|]+)\s*\|\s*(?:Miramax|Miramax Movies)\s*$", "", text)
    text = re.sub(r"(?i)\b(?:scene|clip) from .+$", "", text)
    text = re.sub(r"(?i)^(.+?)\s+(?:in theaters|in cinemas).*?\(([^)]+?) clip\)", r"\1 | \2", text)
    parts = re.split(r"\s*\|\s*|\s+-\s+", text)
    names = [re.sub(r"\s*\((?:19|20)\d\d\)\s*$", "", movie).strip()]
    names += [names[0].split(" (")[0], names[0].split(":")[0]]
    names = [plain(re.sub(r", (?:A|An|The)$", "", n)) for n in names if n]
    scores = []
    for i, part in enumerate(parts):
        s = part.strip(" .:-|#")
        s = re.sub(
            r"(?i)\b(?:(?:exclusive|extended|official|best|full|classic|movie|film|iconic|deleted)\s+)*(?:scene|clip)s?\s*(?:#?\d+)?\s*$",
            "",
            s,
        )
        s = re.sub(
            r"(?i)^(?:(?:exclusive|extended|official|movie|film)\s+)*(?:scene|clip)s?\s*(?:#?\d+)?\s*[:\-]\s*",
            "",
            s,
        )
        s = re.sub(
            r"(?i)\s*(?:\[\s*(?:clip|scene)\s*\]|\(\s*(?:film|movie|official|scene|clip| |\d|/)*\s*\)|#\w+)$",
            "",
            s,
        )
        s = re.sub(r"\s+", " ", s).strip(" \t\n|[]:-")
        if len(s) > 2 and s[0] == s[-1] and s[0] in ('"', "'"):
            s = s[1:-1]
        ident = plain(s)
        if (
            not ident
            or ident in names
            or ident
            in (
                "hbomax",
                "max",
                "mgm",
                "mgmstudios",
                "warnerbros",
                "universal",
                "official",
                "film",
                "clip",
                "scene",
                "uk",
                "hd",
                "netflix",
                "peacock",
                "paramount",
                "tnt",
                "tbs",
                "hulu",
                "sony",
                "amazonprimevideo",
                "primevideo",
                "disney",
                "fox",
                "pixar",
                "lionsgate",
                "marvelentertainment",
                "fandango",
                "clips",
                "studio",
                "movies",
                "studios",
                "disneyplus",
            )
            or ident == plain(studio)
            or ident in ("withcaptions", "hbo", "sonyfilms", "warnerbrosentertainment")
            or ident
            in (
                "tcm",
                "amblin",
                "foxsearchlight",
                "20thcenturyfox",
                "searchlightpictures",
                "miramax",
                "paramountpictures",
                "amblinentertainment",
                "20thcenturystudios",
                "altitudefilms",
                "sonypictures",
            )
            or re.search(
                r"(?i)^(?:own (?:it )?on |starring |the golden year collection|ultimate gangster collection|at uk |a .*? film$|in uk |out now|legally blonde collection)",
                s,
            )
            or (
                i == 0
                and (
                    s.lower().endswith(("trilogy", " collection"))
                    or len(parts) > 2
                    and parts[1].strip().lower().endswith("trilogy")
                )
            )
            or ident.isdigit()
            or re.match(r"(?i)^(?:watch now|now on|in theaters|in cinemas|discover |streaming )", s)
        ):
            continue
        # Prefer a distinct scene name over redundant forms of the movie title.
        duplicate = max(
            (
                min(len(n), len(ident)) / max(len(n), len(ident))
                if n and (ident.startswith(n) or n.startswith(ident))
                else 0
            )
            for n in names
        )
        if i == 0 and len(parts) > 1 and re.match(r"(?i)^(?:National Lampoon|Dr\. Seuss)", s):
            continue
        if re.match(r"(?i)^marvel(?:'s| studios') ", s):
            continue
        if duplicate > 0.88 or (len(parts) > 1 and i == 0 and duplicate > 0.55):
            continue
        scores.append(
            (
                1
                - duplicate * 0.3
                + (0.14 if i == 1 and "|" in text and parts[0].strip().isupper() else 0),
                -i,
                s,
            )
        )
    return max(scores)[-1] if scores else ""


def unit(x):
    return x / np.maximum(1e-9, np.linalg.norm(x, axis=-1, keepdims=True))


def encoder(folder):
    ort.disable_telemetry_events()
    cfg = ort.SessionOptions()
    cfg.intra_op_num_threads = cfg.inter_op_num_threads = 1
    cfg.log_severity_level = 3
    tok = Tokenizer.from_file(str(folder / "tokenizer.json"))
    tok.no_padding()
    tok.enable_truncation(max_length=64)
    session = ort.InferenceSession(
        str(folder / "model_quantized.onnx"), cfg, providers=["CPUExecutionProvider"]
    )
    fields = [v.name for v in session.get_inputs()]

    def encode(text):
        x = tok.encode(text)
        values = {"input_ids": x.ids, "token_type_ids": x.type_ids, "attention_mask": x.attention_mask}
        args = {name: np.array([values[name]], np.int64) for name in fields}
        y = session.run(["last_hidden_state"], args)[0][0]
        return unit(y[0])

    return encode


def cues():
    return json.loads((ROOT.parents[1] / "evaluation/genre_cues.json").read_text(encoding="utf-8"))


def directions(encode, cues):
    # Include both the short genre names and concrete prompts. Remove their shared direction.
    groups = [
        [x[0] for x in cues.values()],
        [f"a scene from a {x[0]} movie" for x in cues.values()],
        [f"a movie scene about {x[1]}" for x in cues.values()],
        [x[2] for x in cues.values()],
    ]
    raw = np.stack([np.stack([encode(sentence) for sentence in group]) for group in groups])
    raw = unit(unit(raw).mean(axis=0))
    return unit(raw - raw.mean(axis=0))


def compress(prototypes, captions):
    """Preserve every cosine against any combination of label vectors.

    Project onto the span of the labels. An extra orthogonal coordinate
    stores the length of the discarded residual of each unit caption.
    This is not a general representation for caption-to-caption comparisons.
    """
    basis = np.linalg.qr(prototypes.astype(float).T, mode="reduced")[0]
    compressed = unit(prototypes) @ basis
    projected = unit(captions) @ basis
    lengths = np.sqrt(np.maximum(0, 1 - np.sum(projected**2, axis=1)))

    def pack(x):
        if not np.isfinite(x).all() or np.any(np.linalg.norm(x, axis=1) < 1e-5):
            raise ValueError("Invalid caption vector")
        return np.clip(np.rint(x * 30000), -30000, 30000).astype("int16")

    small = pack(np.column_stack([compressed, np.zeros(len(prototypes))]))
    descriptors = pack(np.column_stack([projected, lengths]))
    discrepancy = np.max(
        np.abs(
            unit(prototypes) @ unit(captions).T
            - unit(small.astype(float)) @ unit(descriptors.astype(float)).T
        )
    )
    if discrepancy > 1e-4:
        raise ValueError("Unexpected projection error")
    return small, descriptors, float(discrepancy)


def titles(catalog):
    result = {}
    for name in ("movies", "extras"):
        with (catalog / (name + ".csv")).open(encoding="utf-8", newline="") as file:
            for row in csv.DictReader(file):
                result[row["movieId"]] = row["title"]
    return result


def compact(x):
    return json.dumps(x, separators=(",", ":"), ensure_ascii=False)


def compile_index(catalog, model, output):
    for name, expected in FILES.items():
        if hashlib.sha256((model / name).read_bytes()).hexdigest() != expected:
            raise ValueError("Unexpected " + name)
    encode = encoder(model)
    genres = cues()
    prototypes = directions(encode, genres)
    evidence = []
    for name in ("evidence.json", "condensed.json", "publisher.json"):
        evidence.extend(json.loads((ROOT / name).read_text(encoding="utf-8")))
    rows = json.loads((ROOT.parent / "official-scenes.json").read_text(encoding="utf-8"))
    films = titles(catalog)
    by_film = defaultdict(list)
    entries = {}
    for release, record in zip(rows, evidence, strict=True):
        key = release["videoId"]
        mid = release["movieId"]
        if record["videoId"] != key or record["movieId"] != mid or key in entries:
            raise ValueError("Release metadata out of sync")
        if release.get("site") == "rt":
            # The release validator checks the exact title and label separator.
            name = re.split(r" Clip [–-] ", release["title"], maxsplit=1, flags=re.I)[1].strip()
        else:
            name = caption(release["title"], release["studio"], films[mid])
        entries[key] = [record["durationSeconds"], name]
        by_film[mid].append(key)
    # Do not change the order if any row is unlabeled or repeats a label.
    keys = []
    for group in by_film.values():
        names = {entries[k][1].casefold() for k in group}
        if 1 < len(group) <= 128 and len(names) == len(group) and "" not in names:
            keys.extend(group)
    matrix = np.stack([encode(entries[k][1]) for k in keys])
    small, descriptors, err = compress(prototypes, matrix)
    for k, d in zip(keys, descriptors, strict=True):
        entries[k].append(d.tolist())
    index = dict(
        version=1,
        encoder=ENCODER,
        revision=REVISION,
        source=hashlib.sha256(compact(rows).encode("utf-8")).hexdigest(),
        prototypes=dict(zip(genres, small.tolist(), strict=True)),
    )
    lines = [compact(index)[:-1] + ',"entries":{']
    lines.append(",\n".join("  " + compact(k) + ":" + compact(v) for k, v in entries.items()))
    lines.append("}}")
    output.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(
        compact(
            dict(
                films=len(by_film),
                scenes=len(rows),
                rankable=len(keys),
                orderedGroups=sum(len(entries[group[0]]) == 3 for group in by_film.values()),
                maxCosineError=err,
                bytes=output.stat().st_size,
            )
        )
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("catalog", type=Path)
    cli.add_argument("model", type=Path, help="Folder with the pinned tokenizer and quantized CPU model")
    cli.add_argument("--output", type=Path, default=ROOT / "descriptions.json")
    compile_index(**vars(cli.parse_args()))
