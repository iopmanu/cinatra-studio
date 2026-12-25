"""Compare gallery explanations with the real anonymous order using disposable profiles."""
import argparse
from http.cookiejar import CookieJar
import json
from urllib.request import Request, ProxyHandler, HTTPCookieProcessor, build_opener


class Profile:
    def __init__(self, port):
        self.host = f'http://127.0.0.1:{port}'
        self.http = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))

    def send(self, path, value=None):
        data = json.dumps(value).encode() if value is not None else None
        req = Request(self.host+path,headers={'Content-type':'application/json'},data=data)
        with self.http.open(req,timeout=15) as response:
            return json.load(response)

    def gallery(self, personal=True):
        result = self.send('/api/movies/80834/clips'+('' if personal else '?mode=popular'))
        keys = [clip['jobId']+':'+clip['id'] for clip in result['clips']]
        return keys,result


def check(port):
    baseline,cold = Profile(port).gallery(False)
    assert not cold['personalized'] and len(baseline)>10
    positions = {key:i+1 for i,key in enumerate(baseline)}
    profiles = dict(animation=['1','588','364'],horror=['1997','1258','1219'],
                    western=['1266','3681','1209'],own=['80834'],
                    viewed=[],selected=[],other=[])
    signals = dict(viewed=baseline[0],selected=baseline[-10],other='bunny:c05')
    report = {}
    for kind, ratings in profiles.items():
        session = Profile(port)
        for movie in ratings:
            session.send('/api/movies/signals',{'id':movie,'weight':1})
        if kind in signals:
            job,clip = signals[kind].split(':')
            session.send('/api/events',{'jobId':job,'clipId':clip,'type':'open' if kind=='viewed' else 'select'})
        actual,data = session.gallery()
        assert session.gallery(False)[0]==baseline
        assert len(actual)==len(baseline) and set(actual)==set(baseline)
        assert data['compared'] and data['personalized']==(actual!=baseline)
        assert [c['plainRank'] for c in data['clips']]==[positions[key] for key in actual]
        report[kind] = dict(changed=sum(u!=v for u,v in zip(actual,baseline)),
                            newIn10=len(set(actual[:10])-set(baseline[:10])),
                            firstBefore=positions[actual[0]])
    assert not report['own']['changed'] and report['selected']['changed']
    assert all(report[k]['changed'] for k in ('animation','horror','western'))
    return dict(movie='80834',scenes=len(baseline),profiles=report)


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port',type=int,required=True)
    args = parser.parse_args()
    if not __debug__ or args.port==3000 or not 1024<=args.port<=65535:
        parser.error('Use a disposable local instance (not port 3000) with assertions enabled')
    print(json.dumps(check(args.port),indent=2))
