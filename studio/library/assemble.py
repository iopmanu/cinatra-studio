"""Build a fresh Studio library. Never replace an existing catalog or modify input clips."""
import argparse
import csv
import json
from pathlib import Path
import re
import shutil
import tempfile

# MovieLens and IMDb IDs. Only attach IDs after checking the supplied links.csv.
BLENDER = {"bunny": ("80836", "1254207"), "steel": ("104984", "2285752"), "elephants": ("80181", "0807840")}
# Seconds from the start of the *same* Wikimedia Commons video used for the original examples.
WINDOWS = {"sintel": (251, 302, 422), "moon": (379, 423, 543), "hotel": (10, 61, 181),
           "train": (495, 549, 669), "bunny": (57, 87, 133), "spring": (322, 357, 370),
           "llama": (72, 102, 112), "steel": (34, 64, 127), "elephants": (281, 311, 343),
           "charade": (264, 294, 315), "friday": (169, 193, 234), "brain": (440, 465, 507),
           "night": (267, 297, 333), "flowers": (489, 514, 520), "gulliver": (1678, 1708, 1718)}


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def save(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, allow_nan=False, indent=2) + '\n', encoding='utf-8')


def assemble(dst, base, supplement, continuations, catalog):
    with (catalog / 'links.csv').open(encoding='utf-8-sig') as f:
        links = {r['movieId']: r['imdbId'] for r in csv.DictReader(f)}
    result, seen, mapped = [], set(), set()
    for src in filter(None, [base, supplement]):
        for row in read(src / 'manifest.json'):
            name = row['id']
            if not re.fullmatch('[a-z][a-z0-9-]{0,30}', name) or name == 'demo' or name in seen:
                raise ValueError(f"Bad or duplicate sample {name}")
            seen.add(name)
            if name in BLENDER:
                film, imdb = BLENDER[name]
                if links.get(film) == imdb:
                    row['sourceId'] = film
            film = row.get('sourceId')
            if film:
                if film not in links or film in mapped:
                    raise ValueError(f"Missing or duplicate MovieLens ID {film}")
                mapped.add(film)
            out = dst / name
            out.mkdir()
            data = read(src / name / 'analysis.json')
            clips = data['clips']
            parts = [(src / name, clips, 0)]
            if continuations and (continuations / name / 'analysis.json').is_file():
                start, split, stop = WINDOWS[name]
                add = read(continuations / name / 'analysis.json')
                if abs(data['duration'] - (split-start)) > .05 or abs(add['duration'] - (stop-split)) > .05:
                    raise ValueError(f"Unexpected source length for {name}")
                if add['modelRevision'] != data['modelRevision']:
                    raise ValueError("Incompatible CLIP revisions")
                parts.append((continuations / name, add['clips'], data['duration']))
                data['duration'] += add['duration']
                data['sourceStartSec'] = start
                row['credit'] += f" Видео без звука, интервал {start}–{stop} с."
            data['clips'] = []
            cursor = 0
            for folder, fragment, offset in parts:
                for clip in fragment:
                    old = clip['id']
                    index = len(data['clips']) + 1
                    new = f'c{index:02d}'
                    if not re.fullmatch(r'c[0-9]{2}', old) or (not offset and old != new):
                        raise ValueError(f"Unexpected clip ID {old}")
                    if any(len(clip[key]) != 512 for key in ['videoEmbedding', 'textEmbedding', 'imageEmbedding']):
                        raise ValueError(f"Missing CLIP features in {name}")
                    clip.update(id=new, start=offset+clip['start'], end=offset+clip['end'])
                    if abs(clip['start'] - cursor) > .05 or not cursor < clip['end'] <= 180:
                        raise ValueError(f"Timeline gap or overlap at {name}/{new}")
                    cursor = clip['end']
                    if offset:
                        clip['title'] = re.sub(r'^\d+ · ', f'{index:02d} · ', clip['title'])
                    for ext in ['.jpg', '.mp4']:
                        path = folder / (old+ext)
                        if path.is_symlink() or not path.stat().st_size:
                            raise ValueError(f"Invalid media {path}")
                        shutil.copyfile(path, out / (new+ext))
                    data['clips'].append(clip)
            if not 1 <= len(data['clips']) <= 24 or abs(cursor-data['duration']) > .05:
                raise ValueError(f"Invalid analysis for {name}")
            save(out / 'analysis.json', data)
            result.append(row)
    if len(result) > 145:
        raise ValueError("Too many examples for Studio")
    save(dst / 'manifest.json', result)
    print(json.dumps({'sources':len(result), 'linked':len(mapped),
                      'scenes':sum(len(read(dst / m['id'] / 'analysis.json')['clips']) for m in result)}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('base', 'catalog', 'output'):
        parser.add_argument(key, type=Path)
    parser.add_argument('--supplement', type=Path)
    parser.add_argument('--continuations', type=Path)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a fresh output folder")
    args.output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as tmp:
        dst = Path(tmp) / 'output'
        dst.mkdir()
        assemble(dst, args.base, args.supplement, args.continuations, args.catalog)
        dst.rename(args.output)
