import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const context = {window: {}, TextEncoder};
vm.runInNewContext(readFileSync(new URL('./web/captions.js', import.meta.url), 'utf8'), context);
const parse = (text, ms = 60000) => structuredClone(context.window.parseCaptions(text, ms));
const srt = (text, from = '00:00:00,000', to = '00:00:02,500') => from + ' --> ' + to + '\n' + text;
const web = (...blocks) => ['WEBVTT', ...blocks].join('\n\n');

test('SRT accepts BOM, CRLF, multiline cues, optional numbering and exact source times', () => {
  const data = '\ufeff1\r\n00:00:15,005 --> 00:00:16,932\r\n Первая\r\nстрока.\r\n \r\n' +
    srt('Другая сцена.', '00:00:55,100', '00:01:00,000');
  assert.deepEqual(parse(data), [
    {startMs:15005, endMs:16932, text:'Первая строка.'},
    {startMs:55100, endMs:60000, text:'Другая сцена.'}
  ]);
});

test('WebVTT keeps cue text while ignoring headers, settings, identifiers and special blocks', () => {
  const text = [
    '\ufeffWEBVTT CINATRA\nKind: captions\nLanguage: ru',
    'NOTE Пояснение для редактора\nв две строки',
    'STYLE\n::cue { color: lime; }',
    'REGION\nid:demo',
    'test-1\n00:01.095 --> 00:03.006 line:90% align:start\n<v Анна><c.green>Огни</c><00:01.450> города</v>',
    '00:00:03.010 --> 00:00:04.100 region:demo\nСнова <b>день</b>.'
  ].join('\n\n').replaceAll('\n', '\r\n');
  assert.deepEqual(parse(text), [
    {startMs:1095, endMs:3006, text:'Огни города'},
    {startMs:3010, endMs:4100, text:'Снова день.'}
  ]);
});

test('Overlapping voices survive chronological sorting and a partial last cue keeps its words', () => {
  const text = web(
    '00:06.000 --> 00:10.123\nТретья',
    '00:04.050 --> 00:08.000\nПервая',
    '00:04.050 --> 00:07.800\nВторая',
    '00:08.030 --> 00:10.200\nВне ролика'
  );
  assert.deepEqual(parse(text, 8030), [
    {startMs:4050, endMs:8000, text:'Первая'},
    {startMs:4050, endMs:7800, text:'Вторая'},
    {startMs:6000, endMs:8030, text:'Третья'}
  ]);
});

test('No guessed time offset, including subtitles for an entire movie or segmented HLS', () => {
  assert.throws(() => parse(srt('Фильм', '00:04:13,000', '00:04:17,000'), 51000), /смещение/);
  assert.throws(() => parse('WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:180000\n\n00:00.100 --> 00:02.100\nТест'), /сдвиг/);
  assert.equal(parse(web('01:02:03.123 --> 01:02:06.000\nЧас'), 4000000)[0].startMs, 3723123);
});

test('Non-speech markers are skipped without swallowing ordinary parenthetical text', () => {
  const cues = parse([srt('[Музыка] ♪'), srt('{\\an8}<i>Я</i> [шум] здесь<br>и (возможно) останусь.'), srt('♫ Поём вместе ♫')].join('\n\n'));
  assert.deepEqual(cues.map(c => c.text), ['Я здесь и (возможно) останусь.', 'Поём вместе']);
  assert.throws(() => parse(srt('[APPLAUSE]')), /Нет реплик/);
});

test('Never execute untrusted HTML or hide text through bidi overrides', () => {
  const text = '<script>window.ran=true</script><img src="x" onerror="window.ran=true">' +
    '&lt;script&gt;window.ran=true&lt;/script&gt;<style>body{display:none}</style>' +
    'Земля&nbsp;&amp; Луна &#x2014; &#1084;ир. 2 &lt; 3 \u202e';
  assert.equal(parse(srt(text))[0].text, 'Земля & Луна — мир. 2 < 3');
  assert.equal(context.window.ran, undefined);
});

test('Wrong formats, corrupt timing and missing separators fail without returning a partial list', () => {
  for (const value of [null, '', 'WEBVTT', '0,5,Рассвет', 'WEBVTT\n00:00.000 --> 00:05.000\nНет разделителя',
    '1\n00:00:00,000 --> 00:00:01,000', '00:00.000 --> 00:01.000\nНет заголовка',
    srt('Нет', '00:00:01,100', '00:00:01,100'), srt('Нет', '00:00:02,300', '00:00:01,100'),
    srt('Нет', '00:99:00,000'), srt('Нет', '00:00:60,000'), srt('Нет', '-00:00:01,000'),
    srt('Нет', '00:00:01,0'), srt('Нет', '01:00:00,000', '01:00:01,123 лишнее'),
    srt('Да') + '\n' + srt('Нет'), srt('Да') + '\n\nНекорректная строка',
    srt('Нет\u0000'), srt('Нет\ufffd')]) {
    assert.throws(() => parse(value), /[А-Яа-я]/, String(value));
  }
  for (const ms of [0, -1, NaN, Infinity, 15.5]) assert.throws(() => parse(srt('Да'), ms), /длительность/);
});

test('Enforce 500 source cues, also when outside the video, and 300 Unicode code points', () => {
  const full = Array(500).fill(srt('Кадр')).join('\n\n');
  assert.equal(parse(full).length, 500);
  assert.throws(() => parse(full + '\n\n' + srt('Лишний', '00:02:00,000', '00:02:01,000')), /500/);
  const exact = '🌙'.repeat(300);
  assert.equal(parse(srt('<i>' + exact + '</i>'))[0].text, exact);
  assert.throws(() => parse(srt(exact + 'а')), /300/);
});

test('File size limit counts actual UTF-8 bytes, including comments', () => {
  const data = web('00:00.001 --> 00:01.001\nЛуна', 'NOTE Вспомогательная строка');
  const exact = data.padEnd(data.length + 256*1024 - Buffer.byteLength(data), 'x');
  assert.equal(parse(exact).length, 1);
  assert.throws(() => parse(exact.slice(0, -1) + 'я'), /256 КиБ/);
});

test('full-film SRT retains only overlapping dialogue at its original source time', () => {
  const parseFilm = text => structuredClone(context.window.parseCaptions(text, 7200000,
    [{start:7195, end:7199}]));
  const skipped = Array(1500).fill(srt('x'.repeat(160)));
  const end = srt('Финал', '01:59:54,000', '01:59:57,500');
  const before = srt('Раньше', '01:59:50,000', '01:59:55,000');
  const after = srt('Позже', '01:59:59,000', '02:00:00,000');
  assert.deepEqual(parseFilm([...skipped, before, end, after].join('\n\n')),
    [{startMs:7194000,endMs:7197500,text:'Финал'}]);
  assert.throws(() => parseFilm(after), /Нет реплик в предложенных/);
  assert.throws(() => parseFilm(Array(501).fill(end).join('\n\n')), /500/);
  assert.throws(() => parseFilm(' '.repeat(2*1024**2+1)), /2 МиБ/);
});
