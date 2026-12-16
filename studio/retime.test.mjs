import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = {window: {}};
vm.runInNewContext(readFileSync(new URL('./web/retime.js', import.meta.url), 'utf8'), context);
const retime = (cues, cuts) => structuredClone(context.window.retimeCaptions(cues, cuts));
const cut = (startMs, endMs) => ({startMs, endMs});
const line = (startMs, endMs, text = 'Фраза') => ({startMs, endMs, text});

test('Empty input and exact boundary contacts produce no subtitles', () => {
  const none = {cues: [], partialCount: 0};
  assert.deepEqual(retime([], [cut(100, 500)]), none);
  assert.deepEqual(retime([line(0, 200)], []), none);
  assert.deepEqual(retime([line(0, 100), line(200, 250)], [cut(100, 200)]), none);
});

test('Reordering, trimming and silent material all affect the output clock', () => {
  const cues = [line(100, 270, 'А'), line(640, 780, 'Б'), line(850, 950, 'В')];
  const cuts = [cut(700, 900), cut(300, 600), cut(90, 290)];
  assert.deepEqual(retime(cues, cuts), {
    cues: [line(0, 80, 'Б'), line(150, 200, 'В'), line(510, 680, 'А')], partialCount: 2
  });
});

test('A continuous three-shot passage keeps a crossing phrase intact without mutating inputs', () => {
  const cues = Object.freeze([Object.freeze(line(2600, 5726, 'Так выглядит наша планета.'))]);
  const cuts = Object.freeze([cut(2000, 3000), cut(3000, 5000), cut(5000, 6000)].map(Object.freeze));
  assert.deepEqual(retime(cues, cuts), {cues: [line(600, 3726, cues[0].text)], partialCount: 0});
  assert.deepEqual(retime(cues, cuts.slice(1)), {cues: [line(0, 2726, cues[0].text)], partialCount: 1});
});

test('An omitted middle yields two partial appearances even if adjacent in the output', () => {
  assert.deepEqual(retime([line(100, 1100)], [cut(0, 500), cut(501, 1500)]), {
    cues: [line(100, 500), line(500, 1099)], partialCount: 2
  });
});

test('Replayed ranges and identical words in different source cues stay separate', () => {
  const source = [line(0, 400), line(400, 800)];
  assert.deepEqual(retime(source, [cut(0, 800), cut(0, 800), cut(100, 300)]), {
    cues: [line(0, 400), line(400, 800), line(800, 1200), line(1200, 1600), line(1600, 1800)],
    partialCount: 1
  });
});

test('Overlapping speakers preserve separate lines, start order and stable ties', () => {
  const cues = [line(800, 1200, 'В'), line(0, 890, 'А'), line(100, 750, 'Б')];
  const cuts = [cut(250, 600), cut(600, 1000)];
  assert.deepEqual(retime(cues, cuts), {
    cues: [line(0, 640, 'А'), line(0, 500, 'Б'), line(550, 750, 'В')], partialCount: 3
  });
});
