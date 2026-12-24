import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';

function stageResult(stage, dir) {
  const file = 'analysis.json';
  const data = JSON.parse(readFileSync(join(stage, file), 'utf8'));
  const files = new Set();
  if (!Number.isFinite(data.duration) || !Array.isArray(data.clips) || !data.clips.length)
    throw new Error('Invalid analysis');
  for (const c of data.clips) {
    if (!/^c\d+$/.test(c.id) || !Number.isFinite(c.start) || c.start < 0 || !Number.isFinite(c.end)
        || c.end <= c.start || c.end > data.duration + .01)
      throw new Error('Invalid clip');
    for (const ext of ['.mp4', '.jpg']) {
      const name = c.id + ext;
      const stat = statSync(join(stage, name));
      if (files.has(name) || !stat.isFile() || !stat.size) throw new Error('Incomplete clip');
      files.add(name);
    }
  }
  // Media cannot be served before the subsequent SQLite transition to ready.
  for (const name of [...files, file]) renameSync(join(stage, name), join(dir, name));
  return {count: data.clips.length, duration: data.duration};
}

// One web process owns the state volume. The jobs table persists the queue,
// including the number of attempts, before a detached worker can start.
export function createAnalysisQueue(db, storage, python) {
  const update = db.prepare('UPDATE jobs SET meta=? WHERE id=?');
  const save = meta => update.run(JSON.stringify(meta), meta.id);
  const pending = [];
  let running = false, stopping = false, cancel;

  function analyze(meta, input, stage) {
    const args = [join(import.meta.dirname, 'analyze.py'), input, stage, '--title=' + meta.title,
      '--description=' + [meta.description, meta.source?.title, ...(meta.source?.genres || [])].filter(Boolean).join(' ')];
    return new Promise((resolve, reject) => {
      const child = spawn(python, args, {stdio: 'ignore', detached: true});
      cancel = () => {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
      };
      const timer = setTimeout(cancel, 300000);
      const progress = setInterval(() => {
        const count = Array.from({length: 12}, (_, i) => join(stage, 'c' + String(i + 1).padStart(2, '0') + '.jpg'))
          .filter(existsSync).length;
        if (count && meta.progress !== 10 + 7 * count) {
          meta.progress = 10 + 7 * count;
          save(meta);
        }
      }, 1000);
      child.once('error', reject);
      child.once('close', code => {
        clearTimeout(timer);
        clearInterval(progress);
        if (code === 0) resolve();
        else reject(new Error('Analysis failed'));
      });
    });
  }

  async function processNext() {
    while (pending.length && !stopping) {
      const meta = pending.shift(), dir = join(storage, meta.id), input = join(dir, 'original');
      const start = Date.now();
      meta.status = 'processing';
      meta.progress = 10;
      meta.attempt = (meta.attempt || 0) + 1;
      if (!save(meta).changes) continue; // Expired while waiting.
      let stage;
      try {
        stage = mkdtempSync(join(dir, '.analysis-'));
        await analyze(meta, input, stage);
        if (stopping) return;
        Object.assign(meta, stageResult(stage, dir), {status: 'ready', progress: 100, elapsedMs: Date.now() - start});
      } catch {
        if (stopping) return;
        console.warn('Analysis failed');
        Object.assign(meta, {progress: 0, status: 'error',
          error: 'Не удалось обработать файл. Проверьте формат и длительность (6–180 секунд) или выберите другое видео.'});
      } finally {
        cancel = undefined;
        if (stage) rmSync(stage, {recursive: true, force: true});
      }
      delete meta.attempt;
      save(meta);
      // If the process dies in this interval, startup finishes the cleanup.
      rmSync(input, {force: true});
    }
    running = false;
  }

  function wake() {
    if (!running && !stopping && pending.length) {
      running = true;
      void processNext();
    }
  }

  // A write is flushed before INSERT. Files from a crash before INSERT must
  // never enter the queue, even if the multipart upload was almost complete.
  const rows = db.prepare('SELECT id, meta FROM jobs ORDER BY at, rowid').all();
  const known = new Set(rows.map(row => row.id));
  for (const name of readdirSync(storage)) {
    const incoming = /^\.incoming-([a-f0-9-]{36})$/.exec(name);
    if (incoming && !known.has(incoming[1])) rmSync(join(storage, name), {force: true});
  }
  for (const {id, meta: raw} of rows) {
    const meta = JSON.parse(raw);
    const dir = join(storage, id), input = join(dir, 'original');
    const incoming = join(storage, '.incoming-' + id);
    if (existsSync(incoming)) {
      if (meta.status === 'pending' && existsSync(dir) && !existsSync(input)) renameSync(incoming, input);
      else rmSync(incoming);
    }
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (/^\.analysis-[a-zA-Z0-9]{6}$/.test(name)) rmSync(join(dir, name), {recursive: true, force: true});
      }
    }
    if (meta.status === 'pending' || meta.status === 'processing') {
      meta.attempt ??= meta.status === 'processing' ? 1 : 0;
      if (meta.attempt < 2 && existsSync(input)) {
        Object.assign(meta, {status: 'pending', progress: 0});
        save(meta);
        pending.push(meta);
        continue;
      }
      delete meta.attempt;
      Object.assign(meta, {status: 'error', progress: 0, error: 'Обработка прервалась. Загрузите видео ещё раз.'});
      save(meta);
    }
    rmSync(input, {force: true});
  }
  wake();

  async function submit(owner, meta, bytes, checkCapacity) {
    const dir = join(storage, meta.id), incoming = join(storage, '.incoming-' + meta.id);
    let created = false, registered = false;
    try {
      await writeFile(incoming, bytes, {mode: 0o600, flush: true});
      // Another upload can consume the final slot while we await the write.
      checkCapacity(owner);
      mkdirSync(dir, {mode: 0o700});
      created = true;
      db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(meta.id, owner, Date.now(), JSON.stringify(meta));
      registered = true;
      renameSync(incoming, join(dir, 'original'));
    } catch (error) {
      if (registered) db.prepare('DELETE FROM jobs WHERE id=?').run(meta.id);
      if (created) rmSync(dir, {recursive: true, force: true});
      rmSync(incoming, {force: true});
      throw error;
    }
    pending.push(meta);
    wake();
  }

  return {
    get pending() { return pending.length; },
    submit,
    stop() { stopping = true; cancel?.(); }
  };
}
