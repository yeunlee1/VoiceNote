// 시험용 가짜 m4a(MP4) 파일을 만든다. 표본마다 자기 번호를 적어 나눈 조각에 어떤 표본이 들어갔는지 확인할 수 있게 한다.
'use strict';

const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]); };
const full = (type, version, flags, ...parts) => box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
const large = (type, body) => Buffer.concat([u32(1), Buffer.from(type, 'latin1'), u64(16 + body.length), body]);

function esds(objectType) {
  const info = Buffer.from([0x11, 0x88]);
  const specific = Buffer.concat([Buffer.from([0x05, info.length]), info]);
  const config = Buffer.concat([Buffer.from([0x04, 13 + specific.length, objectType, 0x15, 0, 0x18, 0]), u32(128000), u32(128000), specific]);
  const sl = Buffer.from([0x06, 0x01, 0x02]);
  return full('esds', 0, 0, Buffer.from([0x03, 3 + config.length + sl.length]), u16(1), Buffer.from([0]), config, sl);
}
const mp4a = (objectType = 0x40) => box('mp4a', Buffer.alloc(6), u16(1), Buffer.alloc(8), u16(1), u16(16), u16(0), u16(0), u32(48000 * 65536), esds(objectType));
const alac = () => box('alac', Buffer.alloc(6), u16(1), Buffer.alloc(8), u16(1), u16(16), u16(0), u16(0), u32(48000 * 65536));
function sampleBytes(index, size) {
  // 앞 4바이트에 표본 번호를 적고 나머지는 번호의 끝 바이트로 채운다.
  const b = Buffer.alloc(size, index & 255);
  if (size >= 4) b.writeUInt32BE(index);
  return b;
}

function stbl(t, offsets) {
  const runs = [];
  for (const d of t.durations) { if (runs.length && runs.at(-1)[1] === d) runs.at(-1)[0]++; else runs.push([1, d]); }
  const chunkEntries = [];
  t.chunks.forEach((count, i) => { if (!chunkEntries.length || chunkEntries.at(-1)[1] !== count) chunkEntries.push([i + 1, count, t.sdi || 1]); });
  const join = list => Buffer.concat(list);
  // 표본이 수십만 개여도 함수 인자로 펼치지 않도록 표마다 한 덩어리로 붙인다.
  return box('stbl',
    full('stsd', 0, 0, u32(t.entries.length), join(t.entries)),
    full('stts', 0, 0, u32(runs.length), join(runs.flatMap(([c, d]) => [u32(c), u32(d)]))),
    ...(t.ctts ? [full('ctts', 0, 0, u32(1), u32(t.sizes.length), u32(0))] : []),
    full('stsc', 0, 0, u32(chunkEntries.length), join(chunkEntries.flatMap(e => e.map(u32)))),
    t.stz2 ? full('stz2', 0, 0, Buffer.from([0, 0, 0, 16]), u32(t.sizes.length), join(t.sizes.map(u16))) : full('stsz', 0, 0, u32(0), u32(t.sizes.length), join(t.sizes.map(u32))),
    t.co64 ? full('co64', 0, 0, u32(offsets.length), join(offsets.map(u64))) : full('stco', 0, 0, u32(offsets.length), join(offsets.map(u32))));
}
function trak(t, offsets, handler = 'soun') {
  const mdhd = full('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(t.durations.reduce((a, b) => a + b, 0)), u16(0x55c4), u16(0));
  const hdlr = full('hdlr', 0, 0, u32(0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from('Handler\0'));
  const minf = box('minf', handler === 'soun' ? full('smhd', 0, 0, u32(0)) : full('vmhd', 0, 1, Buffer.alloc(8)), stbl(t, offsets));
  const edts = t.elst ? [box('edts', full('elst', 0, 0, u32(1), u32(1000), u32(2048), u32(0x10000)))] : [];
  return box('trak', full('tkhd', 0, 3, Buffer.alloc(80)), ...edts, box('mdia', mdhd, hdlr, minf));
}

function mp4(options = {}) {
  // 표본 수·크기·길이, 묶음 나누기와 사이에 낀 다른 자료, 목차 위치, 64비트 상자, 영상 트랙, 편집 목록, 조각형, 소리 형식을 고를 수 있다.
  const count = options.count ?? 40;
  const sizes = Array.from({ length: count }, (_, i) => (options.sizeOf ? options.sizeOf(i) : 100));
  const durations = Array.from({ length: count }, (_, i) => (options.durationOf ? options.durationOf(i) : 1024));
  const perChunk = options.perChunk ?? count;
  const chunks = [];
  for (let left = count; left > 0; left -= perChunk) chunks.push(Math.min(perChunk, left));
  const gap = options.gap ?? 0;
  const payloadParts = [], relative = [];
  let at = 0, sample = 0;
  for (const n of chunks) {
    relative.push(at);
    for (let k = 0; k < n; k++, sample++) { payloadParts.push(sampleBytes(sample, sizes[sample])); at += sizes[sample]; }
    if (gap) { payloadParts.push(Buffer.alloc(gap, 0xee)); at += gap; }
  }
  const payload = Buffer.concat(payloadParts);
  const entries = options.entries || [options.codec === 'alac' ? alac() : mp4a(options.objectType)];
  const t = { timescale: options.timescale ?? 48000, durations, sizes, chunks, entries, co64: options.co64, elst: options.elst, ctts: options.ctts, stz2: options.stz2, sdi: options.sdi };
  const ftyp = box('ftyp', Buffer.from('3gp4'), u32(0), Buffer.from('isom3gp4'));
  const moov = offsets => box('moov', full('mvhd', 0, 0, Buffer.alloc(96)),
    ...(options.videoFirst ? [trak({ timescale: 90000, durations: [], sizes: [], chunks: [], entries: [box('avc1', Buffer.alloc(78))] }, [], 'vide')] : []),
    trak(t, offsets), ...(options.fragmented ? [box('mvex', full('trex', 0, 0, Buffer.alloc(20)))] : []));
  const mdat = options.largeMdat ? large('mdat', payload) : box('mdat', payload);
  const mdatHeader = mdat.length - payload.length;
  const tail = options.fragmented ? [box('moof', full('mfhd', 0, 0, u32(1)))] : [];
  if (options.moovFirst) {
    const moovSize = moov(relative.map(() => 0)).length;
    const base = ftyp.length + moovSize + mdatHeader;
    return Buffer.concat([ftyp, moov(relative.map(r => base + r)), mdat, ...tail]);
  }
  const base = ftyp.length + mdatHeader;
  return Buffer.concat([ftyp, mdat, moov(relative.map(r => base + r)), ...tail]);
}

module.exports = { mp4, mp4a, sampleBytes };
