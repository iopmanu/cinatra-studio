"""End-to-end checks on an isolated browser identity. Run against a local test server."""
from pathlib import Path
import argparse, json, urllib.request as http, urllib.error, http.cookiejar as cookies
import hashlib, time, uuid


class Client:
    def __init__(self, base):
        self.base = base.rstrip('/')
        self.session = http.build_opener(http.HTTPCookieProcessor(cookies.CookieJar()))

    def call(self, route, method='GET', obj=None, expected=200, headers=None):
        if obj is not None and not isinstance(obj, bytes):
            obj = json.dumps(obj).encode()
            headers = {'Content-Type':'application/json'}
        req = http.Request(self.base + route, method=method, data=obj, headers=headers or {})
        try:
            r = self.session.open(req, timeout=135)
        except urllib.error.HTTPError as e:
            r = e
        with r:
            data = r.read()
            assert r.code == expected, (route,r.code,data[:150])
            return json.loads(data) if r.headers.get_content_type() == 'application/json' else data

    def upload(self, content, filename, src=''):
        key = uuid.uuid4().hex
        parts = []
        for name, val in [('title','Test upload'),('sourceId',src)]:
            parts.append(f'--{key}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{val}\r\n'.encode())
        parts.append(f'--{key}\r\nContent-Disposition: form-data; name="video"; filename="{filename}"\r\nContent-Type: video/mp4\r\n\r\n'.encode())
        parts += [content, f'\r\n--{key}--\r\n'.encode()]
        return self.call('/api/jobs','POST',b''.join(parts),202,{'Content-Type':'multipart/form-data; boundary='+key})['id']

    def wait(self, job):
        start = time.monotonic()
        while time.monotonic()-start < 360:
            meta = self.call('/api/jobs/'+job)
            if meta['status'] in ('ready','error'):
                return meta
            time.sleep(.5)
        raise TimeoutError(job)


def run(base, sample, check_source):
    a,b=Client(base),Client(base)
    report = {'checks':[], 'input_sha256':hashlib.sha256(sample).hexdigest()}
    def check(text, condition):
        assert condition,text
        report['checks'].append(text)
    check('Java ready', a.call('/api/health')['ranker'])
    for path in ['/admin','/admin/ui','/rank','/api/feedback']:
        a.call(path,expected=404)
    check('No admin, feedback list or internal ranking route',True)
    created=[]
    try:
        for val in [sample,b'corrupt video']:
            start=time.monotonic()
            job=a.upload(val,'example.mp4')
            created.append(job)
            meta=a.wait(job)
            if val!=sample:
                check('Malformed video rejected',meta['status']=='error')
                continue
            check('Real upload processed',meta['status']=='ready' and meta['count']>=3)
            report.update(duration=meta['duration'],worker_ms=meta['elapsedMs'],
                          wall_sec=round(time.monotonic()-start,3),scene_count=meta['count'])
            route='/api/jobs/'+job
            b.call(route,expected=404)
            ranked=a.call(route+'/clips')
            report.update(model=ranked['model'],ranker=ranked['engine'])
            clips=ranked['clips']
            check('Unique ranked candidates',len(set(x['id'] for x in clips))==len(clips)>=3)
            check('Timestamps bounded',all(0<=x['start']<x['end']<=meta['duration']+.01 for x in clips))
            c=clips[0]
            b.call(c['src'],expected=404)
            check('Cross-session isolation',True)
            cuts = [{'id': x['id'], 'inMs': 0, 'outMs': 500} for x in clips[:3]]
            b.call(route+'/promo','POST',{'cuts':cuts},404)
            check('Only the upload owner can render the selection',True)
            mp4 = a.call(route+'/promo','POST',{'cuts':cuts})
            check('Three-cut promotion from a new upload', isinstance(mp4, bytes) and b'ftyp' in mp4[:32])
            preview=a.call(c['src'],expected=206,headers={'Range':'bytes=0-31'})
            check('Video range and thumbnail',b'ftyp' in preview and a.call(c['poster'])[:2]==b'\xff\xd8')
            feed=route+'/clips?mode=feed'
            original=a.call(feed)['clips']
            for t in ('open','finish','select'):
                a.call('/api/events','POST',{'jobId':job,'clipId':original[0]['id'],'type':t})
            new=a.call(feed)
            report['feedback_example']={'before':[x['id'] for x in original], 'after':[x['id'] for x in new['clips']]}
            check('History affects feed',new['historyCount']==3 and new['clips'][0]['id']!=original[0]['id'])
            def views(response):
                return next(x['seen'] for x in response['clips'] if x['id']==original[0]['id'])
            a.call('/api/events','POST',{'jobId':job,'clipId':original[0]['id'],'type':'open'})
            check('One completion is one view, replay is two',views(new)==1 and views(a.call(feed))==2)
            check('Editor order independent', a.call(route+'/clips')['clips']==clips)
            a.call('/api/events','DELETE')
            check('Reset restores feed',a.call(feed)['clips']==original)
            a.call('/api/events','POST',{'jobId':job,'clipId':'wrong','type':'open'},400)
            a.call('/api/feedback','POST',{'jobId':job,'difficulty':'invalid'},400)
            check('Invalid events rejected',True)
        if check_source:
            # Explicitly synthetic join test, no implication the demo is a MovieLens film.
            extra=a.upload(sample,'example.mp4','1')
            created.append(extra)
            second=a.wait(extra)
            check('Same filename isolated; known MovieLens ID test fixture resolved',
                  second['id']!=created[0] and second['source']['id']=='1' and second['status']=='ready')
            mixed=a.call('/api/feed')['clips']
            visible={k['jobId'] for k in mixed}
            check('Private uploads stay out of discovery for the author',not visible.intersection(created))
            check('Other session cannot see uploads',not any(k['jobId'] in created for k in b.call('/api/feed')['clips']))
            check('Source reaches ranker input',a.call('/api/jobs/'+extra+'/clips')['clips'][0]['sourceScore']==second['source']['score'])
    finally:
        for job in created:
            if a.call('/api/jobs/'+job)['status'] in ('ready','error'):
                a.call('/api/jobs/'+job,'DELETE')
                a.call('/api/jobs/'+job,expected=404)
    report['checks'].append('Session jobs deleted')
    return report


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('movie',type=Path)
    p.add_argument('--base',default='http://127.0.0.1:3000')
    p.add_argument('--with-source',action='store_true',help='Require local MovieLens data')
    args=p.parse_args()
    print(json.dumps(run(args.base,args.movie.read_bytes(),args.with_source),indent=2,ensure_ascii=False))
