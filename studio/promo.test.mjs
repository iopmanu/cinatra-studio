import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {renderPromo} from './promo.mjs';

const id = i => 'c' + String(i + 1).padStart(2, '0');
const clips = Array.from({length:12}, (_, i) => ({id:id(i), start:i * 1.5, end:(i + 1) * 1.5}));
const full = {id:'c01', inMs:0, outMs:1500};
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin','-v','error','-filter_threads','1', ...args]);
const probe = file => JSON.parse(execFileSync('ffprobe', ['-v','error','-of','json',
  '-show_entries','stream=codec_name,width,height,duration,r_frame_rate,channels',file])).streams;

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'cinatra-render-test-'));
  t.after(() => rm(folder, {recursive:true, force:true}));
  const color = (name, seconds) => `color=c=${name}:size=128x72:r=24:d=${seconds}`;
  const encode = ['-c:v','libx264','-pix_fmt','yuv420p','-threads','1'];
  // First half red and silent, second half blue with a real mono 44.1 kHz tone.
  ffmpeg('-f','lavfi','-i',color('red',.75) + '[r];' + color('blue',.75) + '[b];[r][b]concat=n=2:v=1:a=0',
    '-f','lavfi','-i','sine=frequency=880:sample_rate=44100:duration=0.75,adelay=750',
    ...encode,'-c:a','aac',join(folder, 'c01.mp4'));
  ffmpeg('-f','lavfi','-i',color('lime',1.5), ...encode,join(folder,'c02.mp4'));
  for (let i = 2; i < clips.length; i++)
    await copyFile(join(folder,i === 2 ? 'c01.mp4' : 'c02.mp4'),join(folder,id(i)+'.mp4'));
  return folder;
}

test('Reject malformed, duplicate, foreign and out-of-range cuts before opening media', async () => {
  const invalid = [null, {}, [], [null], [false], [full, full], [full.id], [{...full,id:'../c01'}],
    [{...full,id:'c99'}], [{...full,inMs:'0'}], [{...full,inMs:-1}], [{...full,outMs:499}],
    [{...full,outMs:1501}], [{...full,outMs:501.5}], [{...full,outMs:NaN}], [{...full,inMs:1190,outMs:1150}],
    Array.from({length:13}, (_,i) => ({...full,id:id(i)}))];
  for (const cuts of invalid)
    await assert.rejects(renderPromo({cuts, clips, folder:'missing'}), {status:400});
  await assert.rejects(renderPromo({
    cuts:[{...full,outMs:180_001}],clips:[{id:'c01',start:0,end:180.001}],folder:'missing'
  }), {status:400});
});

test('Render exact cut order, seekable MP4, trimmed audio and silence across missing tracks', async t => {
  const folder = await fixture(t);
  const cuts = [{id:'c02',inMs:261,outMs:781},{id:'c01',inMs:770,outMs:1500},{id:'c03',inMs:120,outMs:732}];
  const {data,durationMs} = await renderPromo({cuts,clips,folder});
  assert.equal(durationMs,1862);
  assert.ok(Buffer.isBuffer(data));
  assert.ok(data.indexOf('moov') > 0 && data.indexOf('moov') < data.indexOf('mdat'));
  const file = join(folder,'result.mp4');
  await writeFile(file,data);
  const [video,audio] = probe(file);
  assert.equal(video.codec_name,'h264');
  assert.deepEqual([video.width,video.height,video.r_frame_rate],[128,72,'24/1']);
  assert.ok(Math.abs(video.duration * 1000 - durationMs) <= 21);
  assert.equal(audio.codec_name,'aac');
  assert.equal(audio.channels,2);
  assert.ok(Math.abs(audio.duration - video.duration) < .03);
  const sound = ffmpeg('-i',file,'-map','0:a','-ac','1','-ar','8000','-f','s16le','-');
  for (const [time,channel,hasTone] of [[.25,1,false],[.90,2,true],[1.65,0,false]]) {
    const pixel = ffmpeg('-ss',String(time),'-i',file,'-frames:v','1','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-');
    assert.ok(pixel[channel] > 220 && pixel.every((v,i) => i === channel || v < 35));
    let peak = 0;
    for (let i = time * 8000; i < time * 8000 + 800; i++)
      peak = Math.max(peak, Math.abs(sound.readInt16LE(i * 2)));
    assert.ok(hasTone ? peak > 800 : peak < 20, `unexpected audio level ${peak} at ${time}`);
  }
});

test('One 500 ms cut stays silent. Rounding on 12 cuts does not drift', async t => {
  const folder = await fixture(t);
  const file = join(folder,'result.mp4');
  const one = await renderPromo({cuts:[{id:'c02',inMs:1000,outMs:1500}],clips,folder});
  await writeFile(file,one.data);
  const streams = probe(file);
  assert.equal(streams.length,1);
  assert.equal(Number(streams[0].duration),.5);
  const cuts = clips.map(c => ({id:c.id,inMs:970,outMs:1490}));
  const all = await renderPromo({cuts,clips,folder});
  await writeFile(file,all.data);
  assert.equal(all.durationMs,12 * 520);
  assert.ok(Math.abs(probe(file)[0].duration * 1000 - all.durationMs) <= 21);
});

test('Missing and damaged media return a safe message without local paths', async t => {
  const folder = await mkdtemp(join(tmpdir(),'cinatra-render-test-'));
  t.after(() => rm(folder, {recursive:true,force:true}));
  const check = () => assert.rejects(renderPromo({cuts:[full],clips,folder}),
    err => err.status === 422 && !err.message.includes(folder));
  await check();
  await writeFile(join(folder,'c01.mp4'),'broken');
  await check();
});

test('Cancellation before launch or while encoding leaves no rendered files', async t => {
  const folder = await fixture(t);
  const before = await readdir(folder);
  const original = process.env.TMPDIR;
  process.env.TMPDIR = folder;
  t.after(() => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
  });
  await assert.rejects(renderPromo({cuts:[full],clips,folder,signal:AbortSignal.abort()}),{status:499});
  const controller = new AbortController();
  const result = renderPromo({cuts:[full],clips,folder,signal:controller.signal});
  for (let attempt = 0; attempt < 500; attempt++) {
    if ((await readdir(folder)).some(f => f.startsWith('cinatra-promo-'))) break;
    await wait(5);
  }
  controller.abort();
  await assert.rejects(result, {status:499});
  assert.deepEqual((await readdir(folder)).sort(),before.sort());
});
