import {execFile} from 'node:child_process';
import {lstat, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Same limits and frame rate as the analyzer's MP4 clips.
const FPS = 24;
const SAMPLE_RATE = 48000;
const MAX_BYTES = 80 * 1024 * 1024;
const MAX_MS = 180_000;
const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov'];
const error = (status, message) => Object.assign(new Error(message), {status});
const unavailable = () => error(422, 'Не удалось прочитать клип. Проверьте доступность сцен и повторите сборку.');

function plan(cuts, clips, folder) {
  if (!Array.isArray(cuts) || !cuts.length || cuts.length > 12)
    throw error(400, 'Для промо выберите от 1 до 12 сцен одного видео.');

  const seen = new Set();
  let durationMs = 0, frames = 0;
  const parts = [];
  for (const cut of cuts) {
    const {id, inMs, outMs} = cut ?? {};
    const clip = typeof id === 'string' && /^c[0-9]{2}$/.test(id) && clips.find(c => c.id === id);
    if (!clip || seen.has(id)) throw error(400, 'В подборке есть неизвестная или повторяющаяся сцена.');
    seen.add(id);
    const lengthMs = Math.round((clip.end - clip.start) * 1000);
    if (!Number.isSafeInteger(inMs) || !Number.isSafeInteger(outMs) || inMs < 0 ||
        !Number.isSafeInteger(lengthMs) || outMs > lengthMs || outMs - inMs < 500)
      throw error(400, 'Проверьте границы сцен. Длина каждой должна быть не менее 0,5 с.');
    durationMs += outMs - inMs;
    if (durationMs > MAX_MS) throw error(400, 'Промо должно длиться не более 180 секунд.');

    // Round the boundaries of the assembled timeline, so rounding errors never accumulate.
    const endFrame = Math.round(durationMs * FPS / 1000);
    parts.push({file:join(folder, id + '.mp4'), inMs, outMs, frames:endFrame - frames});
    frames = endFrame;
  }
  return {parts, durationMs, frames};
}

function checkAbort(signal) {
  if (!signal.aborted) return;
  if (signal.reason?.name === 'TimeoutError')
    throw error(504, 'Сборка заняла слишком много времени. Попробуйте сократить подборку.');
  throw error(499, 'Сборка отменена.');
}

function run(command, args, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    // Wait for the process to close before deleting its private output directory.
    const stop = () => child.kill('SIGKILL');
    const child = execFile(command, args, {maxBuffer:65536, killSignal:'SIGKILL'}, (err, stdout) => {
      signal.removeEventListener('abort', stop);
      if (err?.code === 'ENOENT') reject(error(503, 'Сервис сборки видео временно недоступен.'));
      else if (err) reject(unavailable());
      else resolve(stdout);
    });
    signal.addEventListener('abort', stop, {once:true});
  });
}

async function probe(file, signal) {
  if (!(await lstat(file)).isFile()) throw unavailable();
  const text = await run('ffprobe', ['-v','error', ...inputOptions, '-show_entries',
    'stream=codec_type,width,height,duration', '-of','json',file], signal);
  const {streams} = JSON.parse(text);
  const video = streams.find(s => s.codec_type === 'video');
  if (!video || !(video.width > 0 && video.width <= 960 && video.height > 0 && video.height <= 960) ||
      !Number.isFinite(Number(video.duration))) throw unavailable();
  return {duration:Number(video.duration), audio:streams.some(s => s.codec_type === 'audio')};
}

function encode(parts, audio, output) {
  const args = ['-nostdin','-v','error','-xerror','-filter_complex_threads','1'];
  const filters = [], inputs = [];
  for (const [i, part] of parts.entries()) {
    args.push(...inputOptions, '-threads','1','-i',part.file);
    const first = Math.round(part.inMs * FPS / 1000);
    // The analyzer's millisecond boundary can be a fraction of a frame past the encoded clip.
    filters.push(`[${i}:v:0]fps=${FPS},tpad=stop_mode=clone:stop=3,` +
      `trim=start_frame=${first}:end_frame=${first + part.frames},setpts=PTS-STARTPTS,setsar=1[v${i}]`);
    inputs.push(`[v${i}]`);
    if (audio) {
      const samples = part.frames * SAMPLE_RATE / FPS;
      const start = part.inMs * SAMPLE_RATE / 1000, end = part.outMs * SAMPLE_RATE / 1000;
      // Normalize each audio segment to the exact video frame count, including silent spans.
      const source = part.audio
        ? `[${i}:a:0]aresample=${SAMPLE_RATE}:first_pts=0,aformat=channel_layouts=stereo,` +
          `atrim=start_sample=${start}:end_sample=${end},apad=whole_len=${samples}`
        : `anullsrc=r=${SAMPLE_RATE}:cl=stereo`;
      filters.push(`${source},atrim=end_sample=${samples},asetpts=N/SR/TB[a${i}]`);
      inputs.push(`[a${i}]`);
    }
  }
  filters.push(inputs.join('') + `concat=n=${parts.length}:v=1:a=${Number(audio)}[video]` + (audio ? '[sound]' : ''));
  args.push('-filter_complex',filters.join(';'),'-map','[video]');
  if (audio) args.push('-map','[sound]','-c:a','aac','-b:a','128k','-ac','2');
  args.push('-map_metadata','-1','-map_chapters','-1',
    '-c:v','libx264','-threads:v','2','-preset','veryfast','-crf','20','-pix_fmt','yuv420p',
    '-r',String(FPS),'-maxrate','3000k','-bufsize','3000k','-fs',String(MAX_BYTES),
    '-movflags','+faststart',output);
  return args;
}

// The caller checks ownership and passes the clips and folder of that single authorized job.
export async function renderPromo({cuts, clips, folder, signal}) {
  const timeout = AbortSignal.timeout(120_000);
  const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
  checkAbort(cancel);
  const {parts, durationMs, frames} = plan(cuts, clips, folder);
  let directory;
  try {
    for (const part of parts) {
      const media = await probe(part.file, cancel);
      if (part.outMs / 1000 > media.duration + 2 / FPS) throw unavailable();
      part.audio = media.audio;
    }
    const audio = parts.some(p => p.audio);
    directory = await mkdtemp(join(tmpdir(), 'cinatra-promo-'));
    const output = join(directory, 'promo.mp4');
    await run('ffmpeg', encode(parts, audio, output), cancel);
    if ((await lstat(output)).size > MAX_BYTES)
      throw error(413, 'Промо превышает 80 МиБ. Сократите подборку.');
    // Reject a truncated file even if the encoder reached its size limit with exit code 0.
    const media = await probe(output, cancel);
    if (Math.round(media.duration * FPS) !== frames || media.audio !== audio)
      throw error(422, 'Не удалось собрать все сцены. Проверьте длительность и попробуйте ещё раз.');
    const data = await readFile(output, {signal:cancel});
    return {data, durationMs};
  } catch (e) {
    checkAbort(cancel);
    if (e.status) throw e;
    if (e.code === 'ENOENT') throw unavailable();
    throw error(500, 'Не удалось сохранить промо. Повторите попытку.');
  } finally {
    if (directory) await rm(directory, {recursive:true, force:true});
  }
}
