'use strict';

// Parse plain text only. Render the result using textContent, never innerHTML.
(() => {
  const srtTime = /^(\d{2,6}):([0-5]\d):([0-5]\d),(\d{3})$/;
  const vttTime = /^(?:(\d{2,6}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/;
  const entities = {amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', lrm:'', rlm:''};

  function time(token, vtt, line) {
    const parts = (vtt ? vttTime : srtTime).exec(token);
    if (!parts) {
      const example = vtt ? '00:05.250' : '00:00:05,250';
      throw new Error('Строка ' + line + '. Проверьте время субтитров. Пример записи — ' + example + '.');
    }
    const [, hours = '0', minutes, seconds, millis] = parts;
    return Number(hours) * 3600000 + Number(minutes) * 60000 + Number(seconds) * 1000 + Number(millis);
  }

  function decodeEntity(_, name) {
    if (name[0] !== '#') return entities[name];
    const cp = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
    return String.fromCodePoint(cp);
  }

  function clean(payload) {
    const source = payload
      .replace(/&(#x[\da-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp|lrm|rlm);/g, decodeEntity)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
    const fragments = [];
    let from = 0, skip = '';
    // Drop formatting, karaoke timestamps and entire script/style blocks. No HTML parser.
    for (const tag of source.matchAll(/<(?:[!/?a-zA-Z]|\d{2}:)[^<>]*>/g)) {
      if (!skip) fragments.push(source.slice(from, tag.index));
      const control = /^<(\/?)(script|style)\b/i.exec(tag[0]);
      if (control) {
        const kind = control[2].toLowerCase();
        if (control[1] && skip === kind) skip = '';
        else if (!control[1] && !skip) skip = kind;
      }
      if (/^<br\b/i.test(tag[0])) fragments.push(' ');
      from = tag.index + tag[0].length;
    }
    if (!skip) fragments.push(source.slice(from));
    // Keep bracketed speech and song lyrics. Only remove familiar non-speech annotations.
    return fragments.join('')
      .replace(/\{\\[^{}]*\}/g, '')
      .replace(/[\[(]\s*(?:музыка|шум|аплодисменты|смех|тишина|music|noise|applause|laughter|silence)\s*[\])]/gi, ' ')
      .replace(/[♪♫♬]/g, ' ')
      .replace(/\s+/g, ' ').trim().normalize('NFC');
  }

  // Time zero is the beginning of the submitted source. Never infer an offset from the
  // first cue. Convert subtitles for a longer recording to the excerpt timeline first.
  window.parseCaptions = function parseCaptions(text, durationMs, clips) {
    const sparse = durationMs > 180000 && Array.isArray(clips) && clips.length;
    const maxBytes = sparse ? 2*1024**2 : 256*1024;
    const windows = sparse && clips.map(c => [Math.round(c.start*1000), Math.round(c.end*1000)]);
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
      throw new Error('Укажите длительность исходного видео в миллисекундах.');
    if (typeof text !== 'string') throw new Error('Нужен текст субтитров SRT или WebVTT.');
    if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes)
      throw new Error('Файл субтитров превышает ' + (sparse ? '2 МиБ.' : '256 КиБ.'));
    if (/[\u0000\ufffd]/.test(text)) throw new Error('Сохраните текст субтитров в кодировке UTF-8.');

    const lines = text.replace(/^\ufeff/, '').split(/\r\n?|\n/).map(line => line.trim());
    const vtt = /^WEBVTT(?:[ \t]|$)/.test(lines[0]);
    let i = 0;
    if (vtt) {
      if (lines[0].includes('-->')) throw new Error('Проверьте заголовок WEBVTT.');
      i++;
      while (lines[i]) {
        if (/^X-TIMESTAMP-MAP\b/i.test(lines[i]))
          throw new Error('В файле есть временной сдвиг. Экспортируйте VTT с отсчётом от начала загруженного ролика.');
        if (lines[i].includes('-->')) throw new Error('После заголовка WEBVTT нужна пустая строка.');
        i++;
      }
    }

    const cues = [];
    let count = 0, spoken = false;
    while (i < lines.length) {
      if (!lines[i]) { i++; continue; }
      if (vtt && /^(?:NOTE(?:[ \t].*)?|STYLE|REGION)$/.test(lines[i])) {
        while (lines[i]) i++;
        continue;
      }
      // WebVTT has free-form cue identifiers. SRT indices must be numeric when present.
      if (!lines[i].includes('-->') && (vtt || /^\d+$/.test(lines[i]))) i++;
      const line = i + 1;
      const timing = (lines[i] || '').split(/\s+/);
      if (timing.length < 3 || timing[1] !== '-->')
        throw new Error('Строка ' + line + '. Ожидаются субтитры SRT или WebVTT с интервалами через -->.');
      if (timing.length > 3 && (!vtt || !timing.slice(3).every(s => /^(?:line|position|align|size|vertical|region):\S+$/.test(s))))
        throw new Error('Строка ' + line + '. Проверьте параметры после времени реплики.');
      if (++count > (sparse ? 10000 : 500))
        throw new Error('В файле больше ' + (sparse ? '10 000' : '500') + ' реплик. Выберите отрывок для этого видео.');
      const startMs = time(timing[0], vtt, line);
      const endMs = time(timing[2], vtt, line);
      if (startMs >= endMs) throw new Error('Строка ' + line + '. Конец реплики должен быть позже начала.');
      const first = ++i;
      while (lines[i]) {
        if (lines[i].includes('-->')) throw new Error('Строка ' + (i + 1) + '. Между репликами нужна пустая строка.');
        i++;
      }
      if (first === i) throw new Error('Строка ' + line + '. После времени нужен текст реплики.');
      const content = clean(lines.slice(first, i).join(' '));
      if (!content) continue;
      spoken = true;
      // Sparse proposals retain the absolute movie clock. Avoid sending any unrelated dialogue.
      if (sparse && !windows.some(([a, b]) => startMs < b && endMs > a)) continue;
      if (cues.length >= 500) throw new Error('В сценах больше 500 реплик. Сократите субтитры.');
      if ([...content].length > 300) throw new Error('Строка ' + line + '. Разделите реплику длиннее 300 символов.');
      if (startMs < durationMs) cues.push({startMs, endMs: Math.min(endMs, durationMs), text: content});
    }
    if (!spoken) throw new Error('Нет реплик с текстом. Выберите субтитры SRT или WebVTT.');
    if (sparse && !cues.length) throw new Error('Нет реплик в предложенных сценах. Проверьте время относительно начала фильма.');
    if (!cues.length) throw new Error('Все реплики за пределами ролика. Проверьте смещение относительно начала видео.');
    // Stable ordering preserves separate voices with equal starts and overlapping cues.
    return cues.sort((a,b) => a.startMs - b.startMs);
  };
})();
