import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setImmediate as tick} from 'node:timers/promises';
import {createRankTransport} from './rank-transport.mjs';

const path = '/v2/movies';
const send = (transport, key, route = path) => transport.invoke(route, {key}, () => {});
const health = {ok: true, engines: {movies: 'cinatra-core/movies-v2', clips: 'cinatra-core/scenes-v2',
  draft: 'cinatra-core/draft-v1', discovery: 'cinatra-core/discovery-v1',
          briefLexicon: 'cinatra-core/brief-lexicon-v1', exampleProfiles: 'cinatra-core/example-profiles-v1'}, movies: {learned: true}};

test('FIFO slots, bounded pending work and overload rejection before dispatch', async () => {
  const seen = [], release = [];
  const transport = createRankTransport('http://test', async (_, {body}) => {
    const {key} = JSON.parse(body);
    seen.push(key);
    await new Promise(resolve => release.push(resolve));
    return Response.json({key});
  }, {slots: 2, maxPending: 2});
  const waiting = [1, 2, 3, 4].map(n => send(transport, n));
  await assert.rejects(send(transport, 5), {status: 503, retryAfter: 1});
  assert.deepEqual(seen, [1, 2]);
  assert.equal(transport.state().queued, 2);
  assert.equal(transport.state().active, 2);
  release.shift()();
  await tick();
  assert.deepEqual(seen, [1, 2, 3]);
  release.shift()();
  await tick();
  assert.deepEqual(seen, [1, 2, 3, 4]);
  for (const done of release) done();
  assert.deepEqual(await Promise.all(waiting), [1, 2, 3, 4].map(key => ({key})));
  assert.deepEqual(transport.state(), {active: 0, queued: 0, rejected: 1, failures: 0, timeouts: 0, opened: 0, cooling: 0});
});

test('a queued deadline removes the request and does not poison the circuit', async () => {
  let resume;
  const log = [];
  const transport = createRankTransport('http://test', async (_, {body}) => {
    const {key} = JSON.parse(body);
    log.push(key);
    if (key === 1) await new Promise(resolve => { resume = resolve; });
    return Response.json({key});
  }, {slots: 1, waitMs: 25, threshold: 1});
  const held = send(transport, 1);
  await assert.rejects(send(transport, 2), {status: 503});
  assert.equal(transport.state().queued, 0);
  resume();
  await held;
  await send(transport, 3);
  assert.deepEqual(log, [1, 3]);
  assert.equal(transport.state().opened, 0);
});

test('cooldown isolates a broken route and releases siblings after one recovery request', async t => {
  t.mock.method(console, 'warn', () => {});
  let now = 0, resume;
  const seen = [];
  const transport = createRankTransport('http://test', async (url, {body}) => {
    if (url.endsWith('/health')) return Response.json(health);
    const {key} = JSON.parse(body);
    seen.push(key);
    if (key === 1) return new Response('overload', {status: 503});
    if (key === 2) throw new Error('sensitive upstream details');
    if (key === 4) await new Promise(resolve => { resume = resolve; });
    return Response.json({key});
  }, {threshold: 2, clock: () => now});
  await assert.rejects(send(transport, 1), {status: 503});
  await assert.rejects(send(transport, 2), e => e.status === 503 && !e.message.includes('sensitive'));
  await assert.rejects(send(transport, 3), {status: 503, retryAfter: 2});
  assert.equal((await transport.health()).ready, false);
  now = 2000;
  assert.equal((await transport.health()).ready, true);
  const requests = [4, 5].map(key => send(transport, key));
  await send(transport, 6, '/v2/clips');
  assert.deepEqual(seen, [1, 2, 4, 6]);
  resume();
  await Promise.all(requests);
  assert.deepEqual(seen, [1, 2, 4, 6, 5]);
  assert.equal(transport.state().opened, 1);
});

test('stale success cannot reset a circuit, failed probe reopens and rejects queued siblings', async t => {
  t.mock.method(console, 'warn', () => {});
  let now = 0, resume;
  const seen = [];
  const transport = createRankTransport('http://test', async (_, {body}) => {
    const {key} = JSON.parse(body);
    seen.push(key);
    if (key === 1) {
      await new Promise(resolve => { resume = resolve; });
      return Response.json({});
    }
    return new Response(null, {status: 500});
  }, {clock: () => now, threshold: 1});
  const held = send(transport, 1);
  await assert.rejects(send(transport, 2), {status: 503});
  resume();
  await held;
  await assert.rejects(send(transport, 3), {status: 503});
  now = 2000;
  await Promise.all([4, 5].map(key => assert.rejects(send(transport, key), {status: 503})));
  assert.deepEqual(seen, [1, 2, 4]);
  assert.equal(transport.state().opened, 2);
});

test('bad inputs and invalid user-specific replies fail closed without locking out other viewers', async () => {
  let index = 0;
  const transport = createRankTransport('http://test', async () => ++index === 1
    ? new Response('bad input', {status: 400}) : Response.json({id: 'unrelated'}), {threshold: 1});
  await assert.rejects(send(transport, 1), {status: 503});
  await assert.rejects(transport.invoke(path, {}, () => { throw new Error('invalid response'); }), {status: 503});
  assert.equal(transport.state().opened, 0);
  await send(transport, 3);
  assert.equal(index, 3);
});

test('health coalesces concurrent calls, validates engines and keeps optional preview separate', async t => {
  t.mock.method(console, 'warn', () => {});
  let count = 0, result = health;
  const transport = createRankTransport('http://test', async url => {
    count++;
    if (url.endsWith('/health')) return Response.json(result);
    throw new Error('offline');
  }, {threshold: 1});
  const states = await Promise.all(Array.from({length: 20}, transport.health));
  assert.equal(count, 1);
  for (const state of states) assert.deepEqual(state, {ready: true, orderPreview: true});
  result = {...health, engines: {...health.engines, exampleProfiles: undefined}};
  assert.deepEqual(await transport.health(), {ready: true, orderPreview: false});
  result = {...health, engines: {...health.engines, briefLexicon: undefined}};
  assert.equal((await transport.health()).ready, false);
  result = health;
  await assert.rejects(send(transport, 1, '/v2/movies/learned'), {status: 503});
  assert.deepEqual(await transport.health(), {ready: true, orderPreview: false});
  result = {...health, engines: {...health.engines, clips: 'old-version'}};
  assert.equal((await transport.health()).ready, false);
  result = {ok: true};
  assert.equal((await transport.health()).ready, false);
  result = {...health, extra: 'x'.repeat(16384)};
  assert.equal((await transport.health()).ready, false);
});

test('real HTTP timeouts include stalled response bodies and release the only active slot', async t => {
  let stall = true;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, {'content-type': 'application/json'});
    if (stall) res.write('{');
    else res.end(JSON.stringify(health));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const transport = createRankTransport('http://127.0.0.1:' + server.address().port, fetch,
    {slots: 1, timeoutMs: 250, healthMs: 250});
  await Promise.all([assert.rejects(send(transport, 1), {status: 503}),
    transport.health().then(({ready}) => assert.equal(ready, false))]);
  assert.equal(transport.state().active, 0);
  assert.equal(transport.state().timeouts, 1);
  stall = false;
  assert.equal((await send(transport, 2)).ok, true);
  assert.equal((await transport.health()).ready, true);
});
