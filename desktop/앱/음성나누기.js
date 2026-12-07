// m4a·mp4(AAC) 녹음을 다시 압축하지 않고 표본 경계에서 20분·22MB 안의 조각으로 나누는 Windows 화면 모듈
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MeetingAudioSplit = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const LIMIT_BYTES = 23_068_672;
  const PART_MAX_SECONDS = 1200;
  const FILE_MAX_SECONDS = 14_400;
  // 서버·화면의 22MiB 상한, 휴대폰 불러오기와 같은 조각 20분(전사 요청 하나의 대기 5분 때문)과 4시간 상한이다.
  const MOOV_MAX_BYTES = 64 * 1_048_576;
  const TABLE_MAX_ENTRIES = 10_000_000;
  const TOP_BOX_LIMIT = 100_000;
  const PLAN_TRIES = 64;
  // 목차 크기·표 항목 수·최상위 상자 수와 조각 수 찾기 횟수의 안전 한도다. 넘으면 나눌 수 없는 파일로 본다.
  const AAC_TYPES = new Set([0x40, 0x66, 0x67, 0x68]);
  // MPEG-4 오디오(0x40)와 MPEG-2 AAC 세 프로필(0x66~0x68)이다.
  const AAC_OBJECTS = new Set([1, 2, 3, 4, 5, 6, 29]);
  // 0x40은 MPEG-4 오디오 전체라서 AudioSpecificConfig의 오디오 객체 형식이 AAC 계열(Main·LC·SSR·LTP·SBR·Scalable·PS)일 때만 나눈다.

  class Unsupported extends Error {
    constructor(reason) {
      super(reason);
      this.name = 'Unsupported';
    }
  }
  const unsupported = reason => new Unsupported(reason);

  function label(name) {
    const text = String(name ?? '').trim();
    return text || '고른 파일';
    // 이름을 주지 않는 경우도 있어 그때는 고른 파일이라고 부른다.
  }
  const messages = {
    unsplittable: name => `‘${label(name)}’ 파일은 22MB가 넘는데 나눌 수 없는 형식입니다. 22MB 이하 파일만 불러올 수 있습니다.`,
    tooLong: name => `‘${label(name)}’ 파일은 4시간이 넘어 불러올 수 없습니다.`,
    tooBig: name => `‘${label(name)}’ 파일은 22MB가 넘어 불러올 수 없습니다. 22MB가 넘는 파일은 m4a·mp4(AAC) 녹음만 나눠서 불러올 수 있습니다.`,
  };

  const ascii = text => Uint8Array.from(text, c => c.charCodeAt(0));
  const fourcc = (view, at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
  function u16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n); return b; }
  function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; }
  function u64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; }
  function concat(parts) {
    let length = 0;
    for (const part of parts) length += part.length;
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  }
  const box = (type, ...parts) => { const body = concat(parts); return concat([u32(8 + body.length), ascii(type), body]); };
  const full = (type, version, flags, ...parts) => box(type, Uint8Array.of(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
  function table32(count, valueAt) {
    const out = new Uint8Array(count * 4), view = new DataView(out.buffer);
    for (let i = 0; i < count; i++) view.setUint32(i * 4, valueAt(i));
    return out;
  }

  async function bytesAt(file, start, end) {
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }

  function header(view, at, end) {
    // at에서 시작하는 상자 머리를 읽는다. 크기 1은 뒤 8바이트가 크기, 0은 부모 끝까지다. 범위를 벗어나면 나눌 수 없는 파일이다.
    if (at + 8 > end) throw unsupported('상자 머리가 잘렸습니다.');
    let size = view.getUint32(at), head = 8;
    const type = fourcc(view, at + 4);
    if (size === 1) {
      if (at + 16 > end) throw unsupported('큰 상자 머리가 잘렸습니다.');
      size = Number(view.getBigUint64(at + 8));
      head = 16;
    } else if (size === 0) size = end - at;
    if (size < head || at + size > end) throw unsupported(`${type} 상자 크기가 범위를 벗어납니다.`);
    return { type, start: at, body: at + head, end: at + size };
  }
  function children(view, parent) {
    const list = [];
    for (let at = parent.body; at + 8 <= parent.end;) {
      const child = header(view, at, parent.end);
      list.push(child);
      at = child.end;
    }
    return list;
  }
  function only(view, parent, type) {
    const found = children(view, parent).filter(child => child.type === type);
    if (found.length > 1) throw unsupported(`${type} 상자가 여럿입니다.`);
    return found[0] || null;
  }
  function need(child, type) {
    if (!child) throw unsupported(`${type} 상자가 없습니다.`);
    return child;
  }
  function room(child, at, bytes) {
    if (at + bytes > child.end) throw unsupported(`${child.type} 상자가 짧습니다.`);
  }

  async function topLevel(file) {
    // 파일 첫 단계 상자의 머리만 차례로 읽는다. 소리 바이트(mdat 몸통)는 건너뛴다.
    const boxes = [];
    for (let at = 0; at + 8 <= file.size;) {
      const head = await bytesAt(file, at, Math.min(at + 16, file.size));
      const child = header(new DataView(head.buffer, head.byteOffset, head.byteLength), 0, file.size - at);
      boxes.push({ type: child.type, start: at, body: at + child.body, end: at + child.end });
      if (boxes.length > TOP_BOX_LIMIT) throw unsupported('상자가 너무 많습니다.');
      at += child.end;
    }
    return boxes;
    // 마지막 상자 뒤에 상자 머리(8바이트)보다 짧게 남은 바이트는 채움으로 보고 읽지 않는다.
  }

  function handlerOf(view, trak) {
    const mdia = only(view, trak, 'mdia');
    const hdlr = mdia && only(view, mdia, 'hdlr');
    if (!hdlr) return '';
    room(hdlr, hdlr.body, 12);
    return fourcc(view, hdlr.body + 8);
  }
  function descriptor(view, at, end) {
    // MPEG-4 기술자 머리(태그 1바이트, 7비트씩 이어지는 길이 1~4바이트)를 읽는다.
    if (at + 2 > end) throw unsupported('기술자가 잘렸습니다.');
    const tag = view.getUint8(at);
    let length = 0, pos = at + 1, ended = false;
    for (let i = 0; i < 4 && !ended; i++) {
      if (pos >= end) throw unsupported('기술자 길이가 잘렸습니다.');
      const byte = view.getUint8(pos++);
      length = length * 128 + (byte & 0x7f);
      ended = !(byte & 0x80);
    }
    if (!ended) throw unsupported('기술자 길이가 네 바이트 안에서 끝나지 않습니다.');
    if (pos + length > end) throw unsupported('기술자가 상자 밖으로 나갑니다.');
    return { tag, body: pos, end: pos + length };
  }
  function checkReference(view, dref, index) {
    // 소리 설명이 가리키는 데이터 참조가 이 파일 안(플래그 1)인지 본다. 참조표가 없으면 1번만 이 파일로 본다.
    if (!dref) {
      if (index !== 1) throw unsupported('데이터 참조표가 없는데 1번이 아닌 참조를 씁니다.');
      return;
    }
    room(dref, dref.body, 8);
    const count = view.getUint32(dref.body + 4);
    if (index < 1 || index > count) throw unsupported('없는 데이터 참조를 가리킵니다.');
    const target = children(view, { type: 'dref', body: dref.body + 8, end: dref.end })[index - 1];
    if (!target || !['url ', 'urn ', 'alis'].includes(target.type)) throw unsupported('데이터 참조 항목이 없습니다.');
    room(target, target.body, 4);
    if (!(view.getUint8(target.body + 3) & 1)) throw unsupported('소리 데이터가 다른 파일에 있습니다.');
  }
  function audioObject(view, config) {
    // 디코더 설정(13바이트) 뒤의 DecoderSpecificInfo 앞 5비트가 오디오 객체 형식이다. 31이면 뒤 6비트에 32를 더한다.
    const specific = descriptor(view, config.body + 13, config.end);
    if (specific.tag !== 0x05 || specific.end - specific.body < 2) throw unsupported('오디오 형식 정보가 없습니다.');
    const first = view.getUint8(specific.body), second = view.getUint8(specific.body + 1);
    return first >> 3 === 31 ? 32 + (((first & 0x07) << 3) | (second >> 5)) : first >> 3;
  }
  function soundDescription(view, raw, stsd, dref) {
    // 소리 설명이 하나이고 AAC이며 이 파일 안의 데이터를 가리키는지 본다. 조각에 쓸 stsd(그 설명 하나, 데이터 참조 1번)를 돌려준다.
    room(stsd, stsd.body, 8);
    if (view.getUint32(stsd.body + 4) !== 1) throw unsupported('소리 설명이 하나가 아닙니다.');
    const entry = header(view, stsd.body + 8, stsd.end);
    for (let at = entry.end; at < stsd.end; at++) if (view.getUint8(at)) throw unsupported('선언보다 많은 소리 설명이 있습니다.');
    // 설명 뒤에는 0 채움만 허용한다.
    if (entry.type !== 'mp4a') throw unsupported('AAC 소리가 아닙니다.');
    room(entry, entry.body, 28);
    checkReference(view, dref, view.getUint16(entry.body + 6));
    const version = view.getUint16(entry.body + 8);
    // QuickTime 소리 설명 버전 1·2는 기본 칸 뒤에 16·36바이트가 더 있다.
    const inner = { type: 'mp4a', body: entry.body + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0), end: entry.end };
    if (inner.body > inner.end) throw unsupported('소리 설명이 짧습니다.');
    let esds = only(view, inner, 'esds');
    if (!esds) { const wave = only(view, inner, 'wave'); esds = wave && only(view, wave, 'esds'); }
    esds = need(esds, 'esds');
    const es = descriptor(view, esds.body + 4, esds.end);
    if (es.tag !== 0x03) throw unsupported('ES 기술자가 아닙니다.');
    let at = es.body + 2;
    if (at >= es.end) throw unsupported('ES 기술자가 짧습니다.');
    const flags = view.getUint8(at++);
    if (flags & 0x80) at += 2;
    if (flags & 0x40) { if (at >= es.end) throw unsupported('ES 기술자가 짧습니다.'); at += 1 + view.getUint8(at); }
    if (flags & 0x20) at += 2;
    const config = descriptor(view, at, es.end);
    if (config.tag !== 0x04 || config.body >= config.end) throw unsupported('디코더 설정이 없습니다.');
    const objectType = view.getUint8(config.body);
    if (!AAC_TYPES.has(objectType)) throw unsupported('AAC 소리가 아닙니다.');
    if (objectType === 0x40 && !AAC_OBJECTS.has(audioObject(view, config))) throw unsupported('AAC 계열이 아닌 MPEG-4 오디오입니다.');
    const copied = raw.slice(entry.start, entry.end);
    new DataView(copied.buffer).setUint16(entry.body - entry.start + 6, 1);
    // 새 조각의 데이터 참조표에는 이 파일을 가리키는 1번 하나만 있어서, 설명의 참조 번호(상자 머리 8 또는 16바이트와 예약 6바이트 다음)를 1로 맞춘다.
    return full('stsd', 0, 0, u32(1), copied);
  }
  function entryCount(view, child, width) {
    room(child, child.body, 8);
    const count = view.getUint32(child.body + 4);
    if (count > TABLE_MAX_ENTRIES) throw unsupported(`${child.type} 항목이 너무 많습니다.`);
    room(child, child.body + 8, count * width);
    return count;
  }
  function readSizes(view, stsz) {
    room(stsz, stsz.body, 12);
    const fixed = view.getUint32(stsz.body + 4), count = view.getUint32(stsz.body + 8);
    if (!count || count > TABLE_MAX_ENTRIES) throw unsupported('표본 수가 맞지 않습니다.');
    if (!fixed) room(stsz, stsz.body + 12, count * 4);
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || view.getUint32(stsz.body + 12 + i * 4);
    return sizes;
  }
  function readStarts(view, stts, count) {
    // 표본마다 시작 시각(틱)을 쌓는다. 마지막 칸은 전체 길이다.
    const entries = entryCount(view, stts, 8);
    const starts = new Float64Array(count + 1);
    let sample = 0;
    for (let e = 0; e < entries; e++) {
      const n = view.getUint32(stts.body + 8 + e * 8), delta = view.getUint32(stts.body + 12 + e * 8);
      if (sample + n > count) throw unsupported('시간표와 표본 수가 다릅니다.');
      for (let k = 0; k < n; k++, sample++) starts[sample + 1] = starts[sample] + delta;
    }
    if (sample !== count) throw unsupported('시간표와 표본 수가 다릅니다.');
    return starts;
  }
  function readChunks(view, child) {
    const wide = child.type === 'co64';
    const entries = entryCount(view, child, wide ? 8 : 4);
    const offsets = new Float64Array(entries);
    for (let i = 0; i < entries; i++) offsets[i] = wide ? Number(view.getBigUint64(child.body + 8 + i * 8)) : view.getUint32(child.body + 8 + i * 4);
    return offsets;
  }
  function readOffsets(view, stsc, chunks, sizes) {
    // 묶음표(stsc)와 묶음 위치(stco·co64)로 표본마다 파일 안 위치를 구한다. 묶음마다 차지하는 바이트 구간(runs)도 함께 돌려준다.
    const entries = entryCount(view, stsc, 12);
    if (!entries) throw unsupported('묶음표가 비었습니다.');
    const offsets = new Float64Array(sizes.length), runs = [];
    let sample = 0, previous = 0;
    for (let e = 0; e < entries; e++) {
      const at = stsc.body + 8 + e * 12;
      const first = view.getUint32(at), perChunk = view.getUint32(at + 4), description = view.getUint32(at + 8);
      const next = e + 1 < entries ? view.getUint32(at + 12) : chunks.length + 1;
      if (description !== 1) throw unsupported('두 번째 소리 설명을 쓰는 묶음이 있습니다.');
      if ((e === 0 && first !== 1) || first <= previous || next <= first || next > chunks.length + 1) throw unsupported('묶음표가 어긋납니다.');
      previous = first;
      for (let chunk = first; chunk < next; chunk++) {
        let position = chunks[chunk - 1];
        for (let k = 0; k < perChunk; k++, sample++) {
          if (sample >= sizes.length) throw unsupported('묶음표와 표본 수가 다릅니다.');
          offsets[sample] = position;
          position += sizes[sample];
        }
        if (perChunk) runs.push([chunks[chunk - 1], position]);
        // 표본 크기가 모두 0인 묶음도 위치는 검사하도록 길이 0 구간으로 남긴다.
      }
    }
    if (sample !== sizes.length) throw unsupported('묶음표와 표본 수가 다릅니다.');
    return { offsets, runs };
  }
  function checkRuns(runs, media) {
    // 묶음마다 소리 영역(mdat 몸통) 하나 안에 들어 있어야 하고 묶음끼리 겹치면 안 된다. 목차나 다른 상자를 소리로 옮기지 않기 위함이다.
    // mdat 상자의 크기 칸 0(파일 끝까지)은 topLevel이 몸통 끝을 파일 끝으로 정해 두었고, 여기서는 표본 바이트 구간만 본다.
    runs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let bytes = 0;
    for (let i = 0; i < runs.length; i++) {
      const [start, end] = runs[i];
      if (i && start < runs[i - 1][1]) throw unsupported('묶음이 서로 겹칩니다.');
      if (!media.some(([from, to]) => from <= start && end <= to)) throw unsupported('묶음이 소리 영역 밖을 가리킵니다.');
      bytes += end - start;
    }
    if (!bytes) throw unsupported('소리 바이트가 없습니다.');
  }

  async function read(file) {
    // 상자 머리와 목차(moov)만 읽어 첫 소리 트랙의 표본 표를 만든다. 나눌 수 없는 모양이면 Unsupported를 던지고, 파일을 못 읽으면 그 오류를 그대로 던진다.
    const top = await topLevel(file);
    if (top.some(child => child.type === 'moof')) throw unsupported('조각형 MP4입니다.');
    const moovs = top.filter(child => child.type === 'moov');
    if (moovs.length !== 1) throw unsupported('목차가 없거나 여럿입니다.');
    const media = top.filter(child => child.type === 'mdat').map(child => [child.body, child.end]);
    if (!media.length) throw unsupported('소리 영역(mdat)이 없습니다.');
    if (moovs[0].end - moovs[0].start > MOOV_MAX_BYTES) throw unsupported('목차가 너무 큽니다.');
    const raw = await bytesAt(file, moovs[0].start, moovs[0].end);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const moov = header(view, 0, raw.length);
    if (only(view, moov, 'mvex')) throw unsupported('조각형 MP4입니다.');
    const trak = children(view, moov).find(child => child.type === 'trak' && handlerOf(view, child) === 'soun');
    if (!trak) throw unsupported('소리 트랙이 없습니다.');
    // 영상이 든 파일도 첫 소리 트랙만 본다(휴대폰 불러오기와 같다). 편집 목록(edts)은 쓰지 않아 조각마다 0초부터 시작한다.
    const mdia = need(only(view, trak, 'mdia'), 'mdia');
    const mdhd = need(only(view, mdia, 'mdhd'), 'mdhd');
    room(mdhd, mdhd.body, 4);
    const wideTime = view.getUint8(mdhd.body) === 1;
    room(mdhd, mdhd.body, wideTime ? 36 : 24);
    const timescale = view.getUint32(mdhd.body + (wideTime ? 20 : 12));
    const language = view.getUint16(mdhd.body + (wideTime ? 32 : 20));
    if (!timescale) throw unsupported('시간 척도가 0입니다.');
    const minf = need(only(view, mdia, 'minf'), 'minf');
    const stbl = need(only(view, minf, 'stbl'), 'stbl');
    const dinf = only(view, minf, 'dinf');
    const dref = dinf && only(view, dinf, 'dref');
    const parts = new Map();
    for (const child of children(view, stbl)) {
      if (parts.has(child.type)) throw unsupported(`${child.type} 상자가 여럿입니다.`);
      parts.set(child.type, child);
    }
    if (parts.has('ctts')) throw unsupported('표본 순서표(ctts)가 있습니다.');
    if (parts.has('stz2')) throw unsupported('작은 크기표(stz2)는 나누지 않습니다.');
    if (parts.has('stco') === parts.has('co64')) throw unsupported('묶음 위치표가 없거나 둘입니다.');
    const stsd = soundDescription(view, raw, need(parts.get('stsd'), 'stsd'), dref);
    const sizes = readSizes(view, need(parts.get('stsz'), 'stsz'));
    const starts = readStarts(view, need(parts.get('stts'), 'stts'), sizes.length);
    const { offsets, runs } = readOffsets(view, need(parts.get('stsc'), 'stsc'), readChunks(view, parts.get('stco') || parts.get('co64')), sizes);
    checkRuns(runs, media);
    return { count: sizes.length, sizes, starts, offsets, timescale, language, stsd };
  }

  const MATRIX = table32(9, i => [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000][i]);
  const FTYP = box('ftyp', ascii('M4A '), u32(0), ascii('M4A mp42isom'));
  const time = (duration, fields) => (duration > 0xffffffff ? [1, u64(0), u64(0), ...fields(u64(duration))] : [0, u32(0), u32(0), ...fields(u32(duration))]);
  // 버전 0은 만든·고친 시각과 길이가 4바이트, 버전 1은 8바이트다. 길이가 4바이트를 넘을 때만 버전 1을 쓴다.

  function moovBytes(table, range, dataOffset) {
    // 조각 하나의 목차를 만든다. 소리 설명(stsd)은 원본 그대로 쓰고 표본은 한 묶음(mdat 몸통 시작이 dataOffset)에 둔다.
    const { starts, sizes, timescale, language } = table;
    const count = range.end - range.start;
    const duration = starts[range.end] - starts[range.start];
    const runs = [];
    for (let i = range.start; i < range.end; i++) {
      const delta = starts[i + 1] - starts[i];
      if (runs.length && runs[runs.length - 1][1] === delta) runs[runs.length - 1][0]++;
      else runs.push([1, delta]);
    }
    const [movieVersion, ...movieTimes] = time(duration, d => [u32(timescale), d]);
    const mvhd = full('mvhd', movieVersion, 0, ...movieTimes, u32(0x00010000), u16(0x0100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2));
    const [trackVersion, created, modified, trackDuration] = time(duration, d => [d]);
    const tkhd = full('tkhd', trackVersion, 3, created, modified, u32(1), u32(0), trackDuration, new Uint8Array(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0));
    const [mediaVersion, ...mediaTimes] = time(duration, d => [u32(timescale), d]);
    const mdhd = full('mdhd', mediaVersion, 0, ...mediaTimes, u16(language), u16(0));
    const hdlr = full('hdlr', 0, 0, u32(0), ascii('soun'), new Uint8Array(12), ascii('SoundHandler\0'));
    const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));
    const stbl = box('stbl',
      table.stsd,
      full('stts', 0, 0, u32(runs.length), table32(runs.length * 2, i => runs[i >> 1][i & 1])),
      full('stsc', 0, 0, u32(1), u32(1), u32(count), u32(1)),
      full('stsz', 0, 0, u32(0), u32(count), table32(count, i => sizes[range.start + i])),
      full('stco', 0, 0, u32(1), u32(dataOffset)));
    return box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', full('smhd', 0, 0, u16(0), u16(0)), dinf, stbl))));
  }
  function dataBytes(table, range) {
    let total = 0;
    for (let i = range.start; i < range.end; i++) total += table.sizes[i];
    return total;
  }
  const partBytes = (table, range) => FTYP.length + moovBytes(table, range, 0).length + 8 + dataBytes(table, range);

  function firstAtOrAfter(starts, target, low, high) {
    // starts[low..high] 가운데 target 이상인 첫 번호를 찾는다. 모두 작으면 high다.
    while (low < high) {
      const middle = (low + high) >> 1;
      if (starts[middle] >= target) high = middle;
      else low = middle + 1;
    }
    return low;
  }
  function cut(table, pieces) {
    // 전체 길이를 pieces개로 고르게 나누는 표본 경계를 고른다. 빈 조각이 생기면 null이다.
    const { starts, count } = table, total = starts[count], ranges = [];
    let start = 0;
    for (let k = 1; k <= pieces; k++) {
      const end = k === pieces ? count : firstAtOrAfter(starts, (total * k) / pieces, start + 1, count);
      if (end <= start || (k < pieces && end >= count)) return null;
      ranges.push({ start, end });
      start = end;
    }
    return ranges;
  }
  function plan(table, maxBytes, maxTicks) {
    // 길이를 고르게 나누되, 조각마다 머리말을 더한 실제 크기가 maxBytes 이하이고 길이가 maxTicks 이하가 될 때까지 조각 수를 늘린다.
    let largest = 0;
    for (let i = 0; i < table.count; i++) if (table.sizes[i] > largest) largest = table.sizes[i];
    if (partBytes(table, { start: 0, end: 1 }) - table.sizes[0] + largest > maxBytes) return null;
    const total = table.starts[table.count];
    const least = Math.max(1, Math.ceil(total / maxTicks), Math.ceil(dataBytes(table, { start: 0, end: table.count }) / maxBytes));
    for (let pieces = least; pieces <= Math.min(table.count, least + PLAN_TRIES); pieces++) {
      const ranges = cut(table, pieces);
      if (ranges && ranges.every(range => table.starts[range.end] - table.starts[range.start] <= maxTicks && partBytes(table, range) <= maxBytes)) return ranges;
    }
    return null;
  }
  function partName(name, index) {
    const text = String(name ?? '').trim();
    const dot = text.lastIndexOf('.');
    const stem = (dot > 0 ? text.slice(0, dot) : text) || '녹음';
    return `${stem}-${String(index + 1).padStart(3, '0')}.m4a`;
  }
  function buildPart(file, table, range, name) {
    // 목차는 새로 쓰고 소리 바이트는 원본의 그 구간을 잘라 붙인다. 이어진 표본은 한 토막으로 묶는다.
    const dataOffset = FTYP.length + moovBytes(table, range, 0).length + 8;
    const pieces = [FTYP, moovBytes(table, range, dataOffset), concat([u32(8 + dataBytes(table, range)), ascii('mdat')])];
    let runStart = table.offsets[range.start], runEnd = runStart;
    for (let i = range.start; i < range.end; i++) {
      if (table.offsets[i] !== runEnd) { pieces.push(file.slice(runStart, runEnd)); runStart = table.offsets[i]; }
      runEnd = table.offsets[i] + table.sizes[i];
    }
    pieces.push(file.slice(runStart, runEnd));
    return new File(pieces, name, { type: 'audio/mp4' });
  }

  async function prepare(file, options = {}) {
    // 불러올 m4a·mp4 하나를 어떻게 담을지 정한다.
    // whole: 그대로 담음, split: 나눈 조각(parts)과 조각 길이(seconds), unsplittable: 22MB가 넘는데 나눌 수 없음, tooLong: 4시간 넘음.
    const maxBytes = options.maxBytes || LIMIT_BYTES;
    const partMaxSeconds = options.partMaxSeconds || PART_MAX_SECONDS;
    const fileMaxSeconds = options.fileMaxSeconds || FILE_MAX_SECONDS;
    let table = null;
    try {
      table = await read(file);
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
    }
    if (!table) return file.size > maxBytes ? { kind: 'unsplittable' } : { kind: 'whole' };
    // 목차를 못 읽거나 AAC가 아닌 작은 파일은 지금까지처럼 그대로 담는다.
    const total = table.starts[table.count], maxTicks = partMaxSeconds * table.timescale;
    if (file.size <= maxBytes && total <= maxTicks) return { kind: 'whole' };
    if (total > fileMaxSeconds * table.timescale) return { kind: 'tooLong' };
    const ranges = plan(table, maxBytes, maxTicks);
    if (!ranges) return { kind: 'unsplittable' };
    return {
      kind: 'split',
      parts: ranges.map((range, index) => buildPart(file, table, range, partName(file.name, index))),
      seconds: ranges.map(range => (table.starts[range.end] - table.starts[range.start]) / table.timescale),
    };
  }

  return { LIMIT_BYTES, PART_MAX_SECONDS, FILE_MAX_SECONDS, Unsupported, messages, read, prepare };
});
