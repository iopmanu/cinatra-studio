"""Run only on an isolated, local test installation. Publishes and removes two test selections."""
from pathlib import Path
from urllib.parse import urlparse
import argparse
import json
import time

from harness import Client


def run(base, sample, movie='80834'):
    if urlparse(base).hostname not in {'127.0.0.1', 'localhost', '::1'}:
        raise ValueError('Use a local test instance.')
    author, viewer, other = Client(base), Client(base), Client(base)
    checks, jobs = [], []
    def check(name, value):
        if not value:
            raise AssertionError(name)
        checks.append(name)
    def feed(c):
        return c.call('/api/feed')
    def clips(c):
        return c.call('/api/movies/'+movie+'/clips')['clips']
    def by_job(data, job):
        return [r for r in data if r['jobId']==job]
    def share(c, job, payload, status=200):
        return c.call('/api/jobs/'+job+'/publication','POST',payload,status)
    def unshare(job):
        return author.call('/api/jobs/'+job+'/publication','DELETE')['publication']
    def event(c,k,t):
        return c.call('/api/events','POST',{'jobId':k['jobId'],'clipId':k['id'],'type':t})
    try:
        initial=clips(viewer)
        check('Licensed example for the synthetic MovieLens join',bool(initial))
        for n in range(2):
            jobs.append(author.upload(sample,'sensitive-private-name.mp4',movie))
        ready=[author.wait(job) for job in jobs]
        check('Two private uploads ready',all(j['status']=='ready' and j['publication']['state']=='private' for j in ready))
        job=jobs[0]
        path='/api/jobs/'+job
        owned=author.call(path+'/clips')['clips']
        check('Owner has at least three playable clips',len(owned)>=3 and author.call(owned[0]['poster'])[:2]==b'\xff\xd8')
        check('No implicit sharing, even in the owner discovery feed',
              all(not by_job(feed(c)['clips'],job) for c in (author,viewer)))
        check('Owner can preview linked clips privately in film detail',
              len(by_job(clips(author),job))==len(owned) and not by_job(clips(viewer),job))
        viewer.call(owned[0]['src'],expected=404)
        viewer.call(path+'/clips?mode=feed',expected=404)
        approved=[owned[0]['id'],owned[1]['id']]
        data=dict(title='Public test title',clipIds=approved,consent=True)
        for change in [{'consent':False},{'consent':'true'},{'title':' '},{'title':'a'*101},{'clipIds':[]},
                       {'clipIds':['c99']},{'clipIds':approved[:1]*2}]:
            share(author, job,{**data,**change},400)
        share(viewer,job,data,404)
        check('Consent, ownership, public title and subset enforced',True)
        pending=share(author,job,data)['publication']
        share(author,job,data,409)
        check('Server issued waiting period',pending['state']=='pending'
              and pending['availableAt']>pending['serverNow'] and pending['expiresAt']>pending['availableAt'])
        viewer.call(owned[0]['poster'],expected=404)
        check('Cancellation during waiting period',unshare(job)['state']=='private' and not by_job(clips(viewer),job))
        delay=pending['delayMs']
        start=time.monotonic()
        for j in jobs:
            share(author,j,data)
        check('No early discovery or metadata leak',not by_job(clips(viewer),job)
              and not by_job(feed(viewer)['clips'],job)
              and job not in json.dumps(viewer.call('/api/movies')['showcase']))
        viewer.call(owned[1]['src'],expected=404,headers={'Range':'bytes=0-100'})
        time.sleep(delay/1000+.05)
        state=author.call(path)['publication']
        check('Automatic transition to live',state['state']=='live' and state['serverNow']>=state['availableAt'])
        result=feed(viewer)
        check('Only approved scenes in discovery feed',all(
              sorted(r['id'] for r in by_job(result['clips'],j))==sorted(approved) for j in jobs))
        check('Detail gallery and scoped feed agree on the selection',
              sorted(k['id'] for k in by_job(clips(viewer),job))==sorted(approved)
              and len(viewer.call(path+'/clips?mode=feed')['clips'])==2)
        public=by_job(result['clips'],job)[0]
        check('Public name only',public['shared'] and public['jobTitle']==data['title']
              and 'sensitive-private-name' not in json.dumps([result,clips(viewer),viewer.call('/api/movies')]))
        viewer.call(public['src'],expected=206,headers={'Range':'bytes=0-31'})
        viewer.call(owned[2]['src'],expected=404)
        viewer.call(owned[2]['poster'],expected=404)
        viewer.call('/api/events','POST',{'jobId':job,'clipId':owned[2]['id'],'type':'open'},404)
        for suffix in ['','/clips']:
            viewer.call(path+suffix,expected=404)
        for suffix in ['/promo','/draft','/transcribe']:
            viewer.call(path+suffix,'POST',{},404)
        for suffix in ['', '/publication']:
            viewer.call(path+suffix,'DELETE',expected=404)
        check('Viewer cannot access private media, edit, publish or delete',True)
        key=public['filmKey']
        event(viewer,public,'dislike')
        next_feed=feed(viewer)
        check('Whole film hidden across uploads and official source',not any(
              c['filmKey']==key for c in next_feed['clips']) and not viewer.call(path+'/clips?mode=feed')['clips'])
        check('Other viewer and film detail unaffected',len(by_job(feed(other)['clips'],job))==2
              and len(by_job(clips(viewer),job))==2)
        for _ in range(82):
            event(viewer,next_feed['clips'][0],'open')
        check('Exclusion outlives 80-event ranking window',not any(c['filmKey']==key for c in feed(viewer)['clips']))
        viewer.call('/api/feed/restore','POST',{'filmKey':key})
        check('Restore only requested movie',len(by_job(feed(viewer)['clips'],job))==2)
        unshare(job)
        viewer.call(public['src'],expected=404)
        viewer.call(path+'/clips?mode=feed',expected=404)
        check('Revocation works immediately',not by_job(clips(viewer),job) and not by_job(feed(viewer)['clips'],job)
              and len(author.call(path+'/clips')['clips'])==len(owned))
        author.call('/api/jobs/'+jobs[1],'DELETE')
        old=jobs.pop()
        viewer.call('/media/'+old+'/'+approved[0]+'.jpg',expected=404)
        check('Deleting a live project also revokes its media',not by_job(feed(viewer)['clips'],old))
        return {'checks':checks,'delayMs':delay,'approvedPerUpload':len(approved),
                'ownerSceneCount':len(owned),'elapsedAfterConsentSec':round(time.monotonic()-start,2)}
    finally:
        for j in jobs:
            if author.call('/api/jobs/'+j)['status'] in ('ready','error'):
                author.call('/api/jobs/'+j,'DELETE')
        viewer.call('/api/events','DELETE')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--base',required=True)
    parser.add_argument('video',type=Path,help='A test clip authorized for temporary display to test sessions')
    args=parser.parse_args()
    print(json.dumps(run(args.base,args.video.read_bytes()),ensure_ascii=False,indent=2))
