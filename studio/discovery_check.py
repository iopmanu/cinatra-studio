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
    check('ML latest-small and v2',start['engine']=='cinatra-core/movies-v2' and start['catalogSize'] in (9741,9742,62702,62711,87980,87989) and start['ratingCount']==100836)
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
    known.update({'911','951','2899','968','1924','2747','3833','3022','3629','25769','102747','7074','3310','25750','3306'})
    check('26 correctly linked examples',known<=set(linked))
    check('Every source and no repeated scene IDs',{c['jobId'] for c in initial}=={j['jobId'] for j in start['showcase']}
          and len(set(map(key,initial)))==len(initial)==sum(j['count'] for j in start['showcase']))
    check('Ten different films to start',len({c['filmKey'] for c in initial[:10]})==10)
    only='&onlyClips=1'
    page=films(params=only)
    check('Playable catalog across pages',len(linked)==page['total']==start['clipsTotal']
          and {mid for offset in range(0,len(linked),10) for mid in ids(films(params=only+'&offset='+str(offset)))}==set(linked))
    check('Playable filter and Russian search',ids(films(params=only+'&q='+quote('Носферату')))==['1348']
          and films(params=only+'&q='+quote('Матрица'))['total']==0)
    comedy=films(params=only+'&genre=Comedy')
    check('Playable genre filter',comedy['items'] and all(m['id'] in linked and 'Comedy' in m['genres'] for m in comedy['items']))
    check('Film gallery only includes its own material',len(a.call('/api/movies/80834/clips')['clips'])==sum(j['count'] for j in start['showcase'] if j['sourceId']=='80834')>=10
          and a.call('/api/movies/2571/clips')['clips']==[])
    check('Raw embeddings never returned',all('Embedding' not in str(c) for c in initial))
    detail='/api/movies/80834/clips'
    gallery=lambda c=a, suffix='': c.call(detail+suffix)['clips']
    before=gallery()
    opening=a.call('/api/feed')['funnel']
    check('Funnel counts match the actual catalog',opening['catalogSize']==start['catalogSize'] and opening['films']==len({c['filmKey'] for c in initial})
          and opening['scenes']==len(initial) and opening['shortlist']==12
          and opening['finalists']==36 and opening['selected']==10)
    def shelf(data):
        return [(v['jobId'],v['clipId']) for v in data['showcase']]
    def position(data,job):
        return next(i for i,row in enumerate(data['showcase'],1) if row['jobId']==job)
    try:
        vote('968',1)
        horror=films()
        retrieval=horror['retrieval']
        check('Distinct personal retrieval sources',retrieval['ranked']==60<retrieval['pool']<retrieval['eligible']==start['catalogSize']-1
              and {'genre','popular','discovery','ease','collaborative'} <= {row['id'] for row in retrieval['channels']})
        check('Video shelf changes and respects manual preference',shelf(horror)!=shelf(start) and position(horror,'night')<position(start,'night'))
        personal=gallery()
        check('Cross-film gallery changes, no foreign candidates',
              list(map(key,personal))!=list(map(key,before)) and set(map(key,personal))==set(map(key,before)))
        check('Hero and gallery have the same leading clip',key(personal[0])==next(pair for pair in shelf(horror) if pair[0] in {c['jobId'] for c in personal}))
        check('Without history leaves the profile intact',shelf(films(mode='popular'))==shelf(start)
              and gallery(a,'?mode=popular')==before and films(mode='popular')['profile']==horror['profile'])
        check('Viewer isolation for both levels',shelf(films(b))==shelf(start) and gallery(b)==before)
        reset()
        mark(before[0],'open')
        mark(before[0],'finish')
        next_gallery=gallery()
        scoped=a.call('/api/jobs/'+next_gallery[0]['jobId']+'/clips?mode=feed')
        check('Seen scene moves behind fresh ones',key(next_gallery[-1])==key(before[0]) and next_gallery[-1]['seen']==1)
        check('Studio personal mode, shelf and gallery agree on next scene',
              scoped['clips'][0]['id']==next_gallery[0]['id'] and key(next_gallery[0]) in shelf(films()))
        check('Editorial order independent of viewer',
              a.call('/api/jobs/sintel/clips')['clips']==b.call('/api/jobs/sintel/clips')['clips'])
        reset()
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
        liked_ids=('1','3114','588','364','595','2355','78499','4886')
        for mid in liked_ids:
            vote(mid,1)
        history=films()
        sources={c['id']:c['count'] for c in history['retrieval']['channels']}
        forecast=sources.get('forecast')
        check('Eight likes activate forecast candidates in the full catalog',
              {m['id'] for m in history['profile'] if m['weight']==1}==set(liked_ids)
              and type(forecast) is int and forecast>0)
        check('Consistent animation likes add a separate genre source and visible titles',
              history['retrieval'].get('focusGenre')=='Animation'
              and 0<sources.get('focus',0)<=64
              and sum('Animation' in m['genres'] for m in history['items'][:10])>=3)
        common=films(mode='popular')
        check('Neutral mode has no favorite genre',
              not common['retrieval'].get('focusGenre') and
              all(row['id']!='focus' for row in common['retrieval']['channels']))
        check('Peer, returning and release-year candidates reach the mixer',
              all(0<sources.get(name,0)<=cap for name,cap in [('neighbors',128),('returning',64),('recent',64)]))
        check('No repeats across personalized pages with a longer profile',
              len(set(ids(history)+ids(films(params='&offset=10'))))==20 and
              not set(ids(history)).intersection(m['id'] for m in history['profile']))
        check('Explicit likes keep a separate non-personalized order',
              ids(history)!=ids(films(mode='popular')) and ids(history)==ids(films()))
        reset()
        rejected=next(c['movieId'] for c in initial[:10] if c['movieId'])
        vote(rejected,-1)
        after_movie=feed()
        check('Playable filter keeps rated films',rejected in ids(films(params=only+'&q='+rejected)))
        at=lambda rows:sum(c['movieId']==rejected for c in rows[:10])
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
            'funnel':opening,'personalRetrieval':retrieval,'longProfileRetrieval':history['retrieval'],
            'shelf':{'liked':'968','cold':shelf(start)[:5],'personal':shelf(horror)[:5],
                     'sintelCold':before[0]['id'],'sintelWithPreference':personal[0]['id'],
                     'afterWatchingFirst':next_gallery[0]['id']},
            'example':{'liked':'1','first':first['id'],'oldRank':first['baseRank'],'newRank':first['rank'],
            'positionsChanged':sum(x!=y for x,y in zip(ids(likes),ids(neutral))),
            'rejectedId':rejected,'before':at(initial),'afterNegative':at(after_movie),
            'dislikedScene':key(target),'remainingScenesOfHiddenFilm':remaining}}
    finally: reset()

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--base',default='http://127.0.0.1:3000')
    print(json.dumps(run(p.parse_args().base),ensure_ascii=False,indent=2))
