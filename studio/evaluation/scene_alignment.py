"""Audit within-title swaps using two other encoders on the same public thumbnails."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from genre_vectors import prompts
from visual import unit, experimental


def percentile(scores, series):
    # Midrank among *this* title's eligible clips. Adjacent cuts count separately.
    above = (scores[:,None]>scores[None,:]).sum(axis=1)
    below = (scores[:,None]<scores[None,:]).sum(axis=1)
    return ((above-below)/(len(scores)-1)*.5+.5)[series].mean(axis=1)


def compare(data, tags, text, sig, dino, split):
    rows = data['rows']
    films = {key:genres for _,key,genres,*_ in rows if key}
    ids = np.asarray([r[1] for r in rows],object)
    quality = np.array([r[3] for r in rows])
    # Average the cues, excluding the short genre name, and remove the common direction.
    cues = text.reshape(-1,len(tags),text.shape[-1])[1:].mean(axis=0)
    judge = unit(cues-cues.mean(axis=0))@sig.T
    examples = {key:dino[ids==key].mean(axis=0) for key in films}
    by_film = {}
    maximum = None
    for item in data['orders']:
        key, tag = item['movieId'], item['genre']
        holdout = hashlib.sha256(key.encode('ascii')).digest()[0]%4==0
        if split!='all' and holdout!=(split=='check'):
            continue
        indices = np.asarray(item['series'])
        base = indices[0]
        if len(set(base))!=len(base) or not np.all(ids[indices]==key):
            raise ValueError('Wrong comparison set')
        if not np.all(np.sort(indices,axis=1)==np.sort(base)):
            raise ValueError('Candidate changes are not a reranking')
        # Compare each scene to other works in this genre, relative to the remaining works.
        relevant = [value for k,value in examples.items() if k!=key and tag in films[k]]
        other = [value for k,value in examples.items() if k!=key and tag not in films[k]]
        if not relevant or not other:
            raise ValueError('This audit needs another work for each genre')
        contrast = np.mean(relevant,axis=0)-np.mean(other,axis=0)
        loss = np.max(quality[base]-quality[indices],axis=1)
        maximum = loss if maximum is None else np.maximum(maximum,loss)
        top = indices[:,:3]
        positions = np.empty(len(rows),int)
        positions[base] = np.arange(len(base))
        order = positions[top]
        values = dict(firstChanged=indices[:,0]!=base[0],
                      changedTop3=np.any(np.sort(top,axis=1)!=np.sort(top[0]),axis=1),
                      qualityTop3=quality[top].mean(axis=1),
                      qualityFirst=quality[indices[:,0]],
                      siglipTop3=percentile(judge[tags.index(tag),base],order),
                      dinoTop3=percentile(dino[base]@contrast,order))
        by_film.setdefault(key,[]).append(values)
    counts = {len(items) for items in by_film.values()}
    if len(counts)!=1:
        raise ValueError('Unbalanced genre probes')
    report = dict(films=len(by_film),cases=len(by_film)*counts.pop(),
                  worstQualityLoss=maximum.round(5).tolist(),metrics={})
    # Resample films rather than treating all clips or all ratings as independent.
    rng = np.random.default_rng(107)
    chosen = rng.integers(len(by_film),size=(4000,len(by_film)))
    for name in next(iter(by_film.values()))[0]:
        values = np.stack([np.mean([item[name] for item in items],axis=0) for items in by_film.values()])
        paired = values-values[:,[0]]
        ci = np.percentile(paired[chosen].mean(axis=1),[2.5,97.5],axis=0)
        report['metrics'][name] = dict(means=values.mean(axis=0).round(5).tolist(),
                                       difference95=ci.T.round(5).tolist())
    return report


def vectors(data, library, demo, models):
    files = []
    for key,*_ in data['rows']:
        job,clip = key.split(':')
        if Path(job).name!=job or job in ('.','..') or Path(clip).name!=clip:
            raise ValueError('Expected a public example ID')
        files.append((demo if job=='demo' else library/job)/(clip+'.jpg'))
    tags, rows = prompts()
    return tags, *experimental(models,files,[p for row in rows for p in row])


if __name__=='__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--input',type=Path,required=True)
    p.add_argument('--library',type=Path,required=True)
    p.add_argument('--demo',type=Path,required=True)
    p.add_argument('--experimental',type=Path,required=True)
    p.add_argument('--split',choices=['explore','check','all'],default='all')
    args = p.parse_args()
    data = json.loads(args.input.read_text())
    evidence = vectors(data,args.library,args.demo,args.experimental)
    print(json.dumps(compare(data,*evidence,args.split),indent=2))
