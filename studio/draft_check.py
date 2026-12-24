"""Repeatable service checks against the prepared demo library. No user uploads required."""
import argparse
import json
import time
from itertools import product
from statistics import median
from harness import Client


def main(args):
    client = Client(args.base)
    checks, times, examples = [], [], {}
    health = client.call('/api/health')
    jobs = {j['id']: j for j in client.call('/api/jobs')['jobs'] if j.get('demo')}
    route = '/api/jobs/{}/draft'

    def check(label, value):
        assert value, label
        checks.append(label)

    def run(job, ms=10000, **fields):
        start = time.monotonic()
        result = client.call(route.format(job), 'POST', dict(targetMs=ms, **fields))
        times.append((time.monotonic() - start) * 1000)
        assert result['engine'] == 'cinatra-core/draft-v1'
        assert len(result['items']) == len({c['id'] for c in result['items']}) == 3
        assert sum(c['outMs'] - c['inMs'] for c in result['items']) == result['durationMs'] <= ms
        return result

    def ids(data):
        return [i['id'] for i in data['items']]

    check('Demo and films available', {'demo','train','hotel','moon','sintel'} <= jobs.keys())
    if args.library:
        # Exercise the actual Node / Java boundary, including collection and group
        # metadata missing from the old demo. Do not touch private user jobs.
        blocked = 0
        for key, job in jobs.items():
            result = run(key)
            if job['count'] > 3:
                omitted = ids(result)[0]
                retry = run(key, excluded=[omitted])
                assert omitted not in ids(retry), key
                blocked += 1
        check(f'All {len(jobs)} examples return three clips, {blocked} also respect a rejection', True)
    motion = {}
    for job, topic in [('demo','сияние'),('sintel','дракон'),('moon','луна'),('hotel','чемодан'),('train','поезд')]:
        source = {c['id']: c for c in client.call('/api/jobs/'+job+'/clips')['clips']}
        max_ms = sum(sorted((round((c['end']-c['start'])*1000) for c in source.values()),reverse=True)[:3])
        for style, ms in product(('balanced','dynamic','calm'),(3000,6000,10001,12000,15000,60000)):
            result = run(job, ms, style=style)
            assert result['durationMs'] == min(ms, max_ms)
            assert ms <= max_ms or result['warning']
            last = 0
            for part in result['items']:
                c = source[part['id']]
                assert c['start'] >= last and 0 <= part['inMs'] <= part['outMs']-500
                assert part['outMs'] <= round((c['end']-c['start'])*1000)
                last = c['end']
            if ms == 12000 and job == 'sintel':
                motion[style] = dict(ids=ids(result),mean_motion=round(sum(
                    source[k]['features']['motion'] for k in ids(result))/3,5))
        check(job+' reaches available duration at 6 targets and 3 styles', True)
        answer = run(job, query=topic)
        check(job+' includes a matching scene', answer['matched'] and any(x['match'] for x in answer['items']))
        examples[topic] = ids(answer)
    check('Dynamic has more measured movement than calm on Sintel',
          motion['dynamic']['mean_motion'] > motion['calm']['mean_motion'])
    answer = run('demo', query='зебра', locked=['c02','c03'], excluded=['c01','c04'])
    check('Pins, exclusion and unknown topic', {'c02','c03'} <= set(ids(answer))
          and not {'c01','c04'} & set(ids(answer)) and not answer['matched'] and answer['warning'])
    for patch in ({'targetMs':60001},{'excluded':['c00']},{'locked':['c01','c01']},
                  {'cues':[{'startMs':0,'endMs':60001,'text':'Вне ролика'}]}):
        client.call(route.format('demo'),'POST',dict({'targetMs':10000},**patch),400)
    client.call(route.format('missing'),'POST',{'targetMs':10000},404)
    client.call('/api/jobs/missing/transcribe','POST',None,404)
    check('Invalid jobs and constraints rejected', True)
    cue = dict(startMs=22600,endMs=26853,text='Солнце уходит за горизонт')
    data = run('demo',query='солнце',cues=[cue])
    cuts = {x['id']:x for x in data['items']}
    check('One full sentence across a continuous source edit',
          data['matched'] and cuts['c05']['inMs']<=2600 and cuts['c05']['outMs']==5000
          and cuts['c06']['inMs']==0 and cuts['c06']['outMs']>=1853
          and not any(x['speechCut'] for x in cuts.values()))
    speech = None
    if args.speech:
        check('Russian speech and sample available', health['speech'] and 'orbit' in jobs)
        speech = client.call('/api/jobs/orbit/transcribe','POST')['cues']
        check('Russian ASR recovers the seven demo phrases',len(speech)==7)
        result = run('orbit', query='солнце',cues=speech,autoSpeech=True)
        check('ASR phrase can be located in the actual edits', result['matched']
              and any('солнце' in x['excerpt'].lower() for x in result['items']))
        promo = client.call('/api/jobs/orbit/promo','POST',{'cuts':result['items']})
        check('ASR draft renders to MP4', promo[4:8]==b'ftyp' and len(promo)>50000)
    check('No implicit viewer events', client.call('/api/feed')['historyCount']==0)
    print(json.dumps(dict(checks=checks,examples=examples,motion=motion,
          speech_cues=len(speech) if speech else None,requests=len(times),
          median_ms=round(median(times),2)),ensure_ascii=False,indent=2))


if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--base',default='http://127.0.0.1:3000')
    parser.add_argument('--library',action='store_true',help='Also verify every public example and editorial exclusions')
    parser.add_argument('--speech',action='store_true',help='Also run Vosk and render the narrated demo')
    main(parser.parse_args())
