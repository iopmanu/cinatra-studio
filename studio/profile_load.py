"""Local benchmark for an isolated CINATRA test installation. Uses only synthetic sessions."""
from concurrent.futures import ThreadPoolExecutor
from collections import Counter
from harness import Client
from math import ceil
from threading import Barrier
from time import perf_counter
from urllib.parse import urlsplit
import json, argparse

MOVIES = ('1', '2571', '3114', '32', '47', '260', '293', '593', '296', '367')

def exercise(base):
    assert urlsplit(base).hostname in {'localhost','127.0.0.1','::1'}
    clients = [Client(base) for _ in MOVIES]
    for client, film in zip(clients, MOVIES):
        client.call('/api/movies/signals','POST',{'id':film,'weight':1})

    expected=len(clients[0].call('/api/feed')['clips'])
    assert expected > 0, 'Install the example films'
    def test(route, count, rounds):
        sync=Barrier(count, timeout=40)
        def worker(n):
            client = clients[n]
            measured=[]
            for iteration in range(rounds+3):
                sync.wait()
                start=perf_counter()
                try:
                    r=client.call(route)
                    if route.startswith('/api/movies'):
                        ids=[m['id'] for m in r['items']]
                        assert len(set(ids))==10 and MOVIES[n] not in ids
                    else:
                        assert len(r['clips'])==expected
                    status='ok'
                except AssertionError as err:
                    code=err.args[0][1] if err.args and isinstance(err.args[0],tuple) else 'bad_response'
                    status=str(code)
                except Exception as e:
                    status=type(e).__name__
                if iteration>=3:
                    measured.append((status,(perf_counter()-start)*1000))
            return measured
        with ThreadPoolExecutor(count) as pool:
            data=[x for group in pool.map(worker,range(count)) for x in group]
        timings=sorted(t for status,t in data if status=='ok')
        def percentile(q):
            return round(timings[ceil(len(timings)*q)-1],2) if timings else None
        return dict(route=route,clients=count,rounds=rounds,responses=Counter(row[0] for row in data),
                    success_p50_ms=percentile(.50), success_p95_ms=percentile(.95), success_p99_ms=percentile(.99))
    try:
        return [test(path,n,30) for path in ('/api/movies?limit=10','/api/feed') for n in (1,10)]
    finally:
        for client in clients:
            client.call('/api/movies/signals','DELETE')
if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--base',required=True)
    print(json.dumps(exercise(cli.parse_args().base), indent=2))
