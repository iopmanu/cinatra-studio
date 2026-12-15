"""Reproducible black-box checks against the complete teaching bundle and ML latest-small."""
from harness import Client
import argparse
import json
from urllib.parse import quote

def run(base):
    checks = []
    def check(name,condition):
        if not condition: raise AssertionError(name)
        checks.append(name)
    a, b = Client(base), Client(base)
    def films(c=a, mode='personal', params=''):
        return c.call('/api/movies?limit=10&mode='+mode+params)
    def feed(c=a):
        return c.call('/api/feed')['clips']
    def vote(mid, val):
        return a.call('/api/movies/signals','POST',{'id':mid,'weight':val})
    def ids(result):
        return [m['id'] for m in result['items']]
    def key(c):
        return (c['jobId'],c['id'])
    def mark(c,t):
        return a.call('/api/events','POST',{'jobId':c['jobId'],'clipId':c['id'],'type':t})
    def reset():
        a.call('/api/movies/signals','DELETE')
    start=films()
    check('ML latest-small and v2',start['engine']=='cinatra-core/movies-v2' and start['catalogSize']==9742 and start['ratingCount']==100836)
    check('Cold-start equals neutral order',not start['profile'] and ids(start)==ids(films(mode='popular')))
    check('Pagination, distinct IDs',len(set(ids(start)+ids(films(params='&offset=10'))))==20)
    check('Russian, original title and ID',all(ids(films(params='&q='+quote(q)))[0]=='2571' for q in ('Матрица','Матр','Matrix','2571')))
    filtered=films(params='&genre=Comedy')
    check('Genre enforced',len(filtered['items'])==10 and all('Comedy' in m['genres'] for m in filtered['items']))
    a.call('/api/movies/signals','POST',{'id':'-1','weight':1},400)
    a.call('/api/movies/signals','POST',{'id':'1','weight':2},400)
    a.call('/api/movies/signals','POST',{'id':'999999999','weight':1},404)
    a.call('/api/movies?limit=61',expected=400)
    for path in ('/rank','/v2/clips','/v2/movies','/catalog/ratings.csv','/api/feedback','/admin'):
        a.call(path,expected=404)
    check('Private routes and invalid feedback rejected',True)
    initial=feed()
    linked={j['sourceId']:j for j in start['showcase'] if j['sourceId']}
    known={'80834','32898','49389','140541','7302','82848','62383','6433','8235','1348','6987'}
    check('Eleven correctly linked examples',known<=set(linked))
    check('Every source and no repeated scene IDs',{c['jobId'] for c in initial}=={j['jobId'] for j in start['showcase']}
          and len(set(map(key,initial)))==len(initial)==sum(j['count'] for j in start['showcase']))
    check('Ten different films to start',len({c['filmKey'] for c in initial[:10]})==10)
    only='&onlyClips=1'
    page=films(params=only)
    check('Playable catalog across pages',len(linked)==page['total']==start['clipsTotal']
          and set(ids(page)+ids(films(params=only+'&offset=10')))==set(linked))
    check('Playable filter and Russian search',ids(films(params=only+'&q='+quote('Носферату')))==['1348']
          and films(params=only+'&q='+quote('Матрица'))['total']==0)
    comedy=films(params=only+'&genre=Comedy')
    check('Playable genre filter',comedy['items'] and all(m['id'] in linked and 'Comedy' in m['genres'] for m in comedy['items']))
    check('Film gallery only includes its own material',len(a.call('/api/movies/80834/clips')['clips'])==10
          and a.call('/api/movies/2571/clips')['clips']==[])
    check('Raw embeddings never returned',all('Embedding' not in str(c) for c in initial))
    try:
        vote('1',1)
        likes=films()
        neutral=films(mode='popular')
        check('Explicit vote modifies results',ids(likes)!=ids(neutral) and '1' not in ids(likes) and '1' not in ids(neutral))
        check('Reason and position lift',any(m['baseRank']>m['rank'] and m['reason'] for m in likes['items']))
        rows=films(params='&q=Toy%20Story')
        check('Search keeps voted titles visible','1' in ids(rows))
        vote('1',-1)
        check('One rating per person and film',len(films()['profile'])==1 and films()['profile'][0]['weight']==-1)
        vote('1',0)
        check('Undo reverts to original order',ids(films())==ids(start))
        vote('80834',-1)
        after_movie=feed()
        check('Playable filter keeps rated films','80834' in ids(films(params=only+'&q=80834')))
        at=lambda rows:sum(c['movieId']=='80834' for c in rows[:10])
        check('Catalog feedback affects scenes',at(after_movie)<at(initial))
        check('Movie ratings are isolated',not films(b)['profile'] and ids(films(b))==ids(start))
        reset()
        target=next(c for c in initial if c['movieId'])
        mark(target,'open')
        mark(target,'finish')
        implicit=films()
        check('From watch to movie feedback',any(m['id']==target['movieId'] and m['origin']=='clips' and 0<m['weight']<1 for m in implicit['profile']))
        mark(target,'select')
        mark(target,'dislike')
        current=feed()
        remaining=sum(c['filmKey']==target['filmKey'] for c in current)
        check('Dislike hides whole film across reloads',not remaining and not any(c['filmKey']==target['filmKey'] for c in feed()))
        check('Hidden films are private',any(c['filmKey']==target['filmKey'] for c in feed(b)))
        check('Negative movie evidence after dislike',films()['profile'][0]['weight']<0)
        mark(target,'undislike')
        check('Dislike undo',any(key(c)==key(target) and not c['disliked'] for c in feed()))
        vote('2571',1)
        a.call('/api/events','DELETE')
        check('Clip-only reset preserves manual ratings',len(films()['profile'])==1 and films()['profile'][0]['id']=='2571')
        reset()
        check('Full reset restores scenes and catalog',not films()['profile'] and ids(films())==ids(start) and list(map(key,initial))==list(map(key,feed())))
        first=likes['items'][0]
        return {'checks':checks,'catalogSize':start['catalogSize'],'ratingCount':start['ratingCount'],
            'scenes':len(initial),'filmsWithVideo':len(linked),'top10Sources':[c['jobId'] for c in initial[:10]],
            'example':{'liked':'1','first':first['id'],'oldRank':first['baseRank'],'newRank':first['rank'],
            'positionsChanged':sum(x!=y for x,y in zip(ids(likes),ids(neutral))),
            'sintelBefore':at(initial),'sintelAfterNegative':at(after_movie),
            'dislikedScene':key(target),'remainingScenesOfHiddenFilm':remaining}}
    finally: reset()

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--base',default='http://127.0.0.1:3000')
    print(json.dumps(run(p.parse_args().base),ensure_ascii=False,indent=2))
