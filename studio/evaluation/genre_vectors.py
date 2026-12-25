"""Build the small immutable table used by scenes.pbtxt, using Studio's pinned CLIP."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import analyze
from semantic import normalize, pack

import numpy as np


def prompts():
    cues = json.loads(Path(__file__).with_name('genre_cues.json').read_text(encoding='utf-8'))
    templates = [
        ('a scene from a {} movie', 0),
        ('a still from a film showing {}', 1),
        ('a movie scene featuring {}', 2),
        ('a photo of {}', 1),
        ('a film frame featuring {}', 2),
    ]
    return list(cues), [[pattern.format(cue[index]) for cue in cues.values()] for pattern, index in templates]


def embed(encode):
    # Quantized inference depends on batch composition. Keep batches fixed.
    keys, rows = prompts()
    vectors = [np.concatenate([encode(row[i:i+6]) for i in range(0,len(row),6)]) for row in rows]
    return keys, normalize(np.stack(vectors))


def centered(keys, vectors):
    # Equal mass on the genre name and on the more specific visual descriptions.
    mixture = .5 * vectors[0] + .5 * vectors[1:].mean(axis=0)
    return dict(zip(keys, map(pack, normalize(mixture - mixture.mean(axis=0))), strict=True))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    _, text = analyze.clip_model()
    args.output.write_text(json.dumps(centered(*embed(text)), indent=2)+'\n', encoding='utf-8')
