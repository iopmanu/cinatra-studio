import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, existsSync, readdirSync, rmSync, writeFileSync, mkdirSync, renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {setTimeout as wait} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';

// Launch the actual Node HTTP server and isolate its database and workers.
// This synthetic analyzer tests file handoff and crash recovery, not quality.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cinatra-recovery-'));
  const worker = join(dir, 'test-worker');
  writeFileSync(worker, `#!/usr/bin/env node
    const fs = require('node:fs');
    const [, , , input, stage] = process.argv;
    const content = fs.readFileSync(input, 'utf8');
    fs.appendFileSync(__dirname + '/started', content + '\\n');
    fs.writeFileSync(stage + '/c01.jpg', content);
    fs.writeFileSync(stage + '/analysis.json', JSON.stringify({duration: 6, clips: [{id:'c01', start:0, end:6}]}));
    if (content === 'partial') process.exit(0);
    if (content === 'interrupt' && !fs.existsSync(__dirname + '/continue')) {
      setTimeout(() => process.exit(1), 30000);
    } else {
      fs.writeFileSync(stage + '/c01.mp4', content);
    }
  `, {mode: 0o700});
  let child, base;
  const headers = {cookie: 'cinatra=' + 'a'.repeat(48)};
  async function start(rankUrl = 'http://127.0.0.1:1') {
    child = spawn(process.execPath, [join(import.meta.dirname, 'server.mjs')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {...process.env, STUDIO_DIR: dir, STUDIO_DEMO: join(dir, 'none'), STUDIO_SHOWCASE: join(dir, 'none'),
        HOST: '127.0.0.1', PORT: '0', PYTHON: worker, RANK_URL: rankUrl}
    });
    const [line] = await once(child.stdout, 'data', {signal: AbortSignal.timeout(5000)});
    base = 'http://127.0.0.1:' + line.toString().match(/port: (\d+)/)[1];
  }
  async function stop() {
    if (child && child.exitCode == null && child.signalCode == null) {
      const exited = once(child, 'exit', {signal: AbortSignal.timeout(5000)});
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
    }
  }
  t.after(async () => {
    await stop();
    rmSync(dir, {recursive: true, force: true});
  });
  const get = (path, options = {}) => fetch(base + path, {headers, ...options, signal: AbortSignal.timeout(4000)});
  async function upload(content) {
    const body = new FormData();
    body.append('video', new Blob([content]), 'sample.mp4');
    const res = await get('/api/jobs', {method: 'POST', body});
    assert.equal(res.status, 202);
    return (await res.json()).id;
  }
  const job = async id => (await get('/api/jobs/' + id)).json();
  return {start, stop, upload, get, job, dir};
}

async function eventually(predicate) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (await predicate()) return;
    await wait(15);
  }
  assert.fail('Timed out waiting for worker state');
}

test('shutdown preserves original, first retry uses fresh outputs and drains the pending queue', async t => {
  const {start, stop, upload, job, get, dir} = fixture(t);
  await start();
  const first = await upload('interrupt'), second = await upload('second');
  await eventually(() => existsSync(join(dir, 'started')));
  assert.equal((await job(first)).status, 'processing');
  assert.equal((await job(second)).status, 'pending');
  await stop();
  for (const id of [first, second]) assert.ok(existsSync(join(dir, id, 'original')));
  // Inject the two additional crash windows on either side of INSERT.
  const orphan = join(dir, '.incoming-00000000-0000-4000-8000-000000000000');
  writeFileSync(orphan, 'incomplete');
  renameSync(join(dir, second, 'original'), join(dir, '.incoming-' + second));
  const stale = join(dir, first, '.analysis-123456');
  mkdirSync(stale);
  writeFileSync(join(stale, 'c01.mp4'), 'stale');
  writeFileSync(join(dir, 'continue'), '');
  await start();
  await eventually(async () => (await job(second)).status === 'ready');
  assert.equal((await job(first)).status, 'ready');
  assert.ok(!existsSync(orphan));
  assert.ok(!existsSync(join(dir, '.incoming-' + second)));
  assert.equal((await job(first)).publication.state, 'private');
  assert.equal(await (await get('/media/' + first + '/c01.mp4')).text(), 'interrupt');
  assert.equal((await get('/media/' + first + '/c01.mp4', {headers: {}})).status, 404);
  for (const id of [first, second])
    assert.deepEqual(readdirSync(join(dir, id)).sort(), ['analysis.json', 'c01.jpg', 'c01.mp4']);
  // Crash after the ready commit, before deletion of the input.
  await stop();
  writeFileSync(join(dir, first, 'original'), 'leftover');
  await start();
  assert.equal((await job(first)).status, 'ready');
  assert.ok(!existsSync(join(dir, first, 'original')));
});

test('the second interruption is terminal, and incomplete outputs never become visible', async t => {
  const {start, stop, upload, job, get, dir} = fixture(t);
  await start();
  const id = await upload('interrupt');
  await eventually(() => existsSync(join(dir, 'started')));
  await stop();
  await start();
  assert.equal((await job(id)).attempt, 2);
  await stop();
  await start();
  assert.equal((await job(id)).status, 'error');
  assert.ok(!existsSync(join(dir, id, 'original')));
  const broken = await upload('partial');
  const next = await upload('valid');
  await eventually(async () => (await job(next)).status === 'ready');
  assert.equal((await job(broken)).status, 'error');
  assert.deepEqual(readdirSync(join(dir, broken)), []);
  assert.equal((await get('/media/' + broken + '/c01.jpg')).status, 404);
});

test('expired and missing jobs cannot block startup or trigger a retry', async t => {
  const {start, stop, upload, job, dir} = fixture(t);
  await start();
  const expired = await upload('interrupt'), lost = await upload('second');
  await stop();
  const db = new DatabaseSync(join(dir, 'studio.sqlite'));
  db.prepare('UPDATE jobs SET at=0 WHERE id=?').run(expired);
  db.close();
  rmSync(join(dir, lost, 'original'));
  await start();
  assert.ok(!existsSync(join(dir, expired)));
  assert.equal((await job(lost)).status, 'error');
});

test('degraded readiness, Retry-After and live local endpoints during a ranking outage', async t => {
  let available = false;
  const upstream = createServer((req, res) => {
    req.resume();
    if (!available) { res.writeHead(503); res.end('temporary failure'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/health'
      ? {ok: true, engines: {movies: 'cinatra-core/movies-v2', clips: 'cinatra-core/scenes-v2',
          draft: 'cinatra-core/draft-v1', discovery: 'cinatra-core/discovery-v1',
          briefLexicon: 'cinatra-core/brief-lexicon-v1', exampleProfiles: 'cinatra-core/example-profiles-v1'}}
      : {engine: 'cinatra-core/movies-v2', items: [], total: 0, genres: [], available: false}));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const {start, get} = fixture(t);
  await start('http://127.0.0.1:' + upstream.address().port);
  const live = await get('/api/live', {headers: {}});
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('set-cookie'), null);
  assert.equal((await get('/api/health')).status, 503);
  assert.equal((await get('/api/jobs')).status, 200);
  const failure = await get('/api/movies/saved?ids=1');
  assert.equal(failure.status, 503);
  assert.equal(failure.headers.get('retry-after'), '1');
  assert.doesNotMatch(await failure.text(), /temporary failure/);
  available = true;
  const ready = await get('/api/health');
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).transport.failures, 1);
  assert.equal((await get('/api/movies/saved?ids=1')).status, 200);
});
