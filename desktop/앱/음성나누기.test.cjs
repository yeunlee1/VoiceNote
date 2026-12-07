// m4a 나누기 모듈(음성나누기.js)이 목차만 읽어 20분·22MB 안의 조각을 만들고, 나눌 수 없는 형식을 가려내는지 가짜 MP4로 검증한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Split = require('./음성나누기.js');

const { mp4, mp4a, sampleBytes } = require('../tests/가짜MP4.cjs');
const file = (bytes, name = '통화 녹음.m4a') => new File([bytes], name, { type: 'audio/x-m4a' });

async function samplesOf(part) {
  // 조각을 다시 읽어 표본 번호(앞 4바이트)·크기·길이를 차례로 돌려준다.
  const table = await Split.read(part);
  const bytes = Buffer.from(await part.arrayBuffer());
  const out = [];
  for (let i = 0; i < table.count; i++) {
    const sample = bytes.subarray(table.offsets[i], table.offsets[i] + table.sizes[i]);
    out.push({ index: sample.readUInt32BE(0), size: table.sizes[i], duration: table.starts[i + 1] - table.starts[i], intact: sample.equals(sampleBytes(sample.readUInt32BE(0), table.sizes[i])) });
  }
  return { table, out };
}
async function assertCovers(parts, count, durationOf = () => 1024, sizeOf = () => 100) {
  // 조각들의 표본을 이어 붙이면 원래 표본 전부가 순서대로 한 번씩, 크기·길이·내용 그대로 나와야 한다.
  const all = [];
  for (const part of parts) all.push(...(await samplesOf(part)).out);
  assert.equal(all.length, count);
  all.forEach((s, i) => {
    assert.equal(s.index, i, `표본 ${i} 순서`);
    assert.equal(s.size, sizeOf(i), `표본 ${i} 크기`);
    assert.equal(s.duration, durationOf(i), `표본 ${i} 길이`);
    assert.ok(s.intact, `표본 ${i} 내용`);
  });
}

test('목차를 읽어 표본 수·크기·길이·위치와 소리 설명을 돌려준다', async () => {
  const bytes = mp4({ count: 10, durationOf: i => (i === 3 ? 1023 : 1024) });
  const table = await Split.read(file(bytes));
  assert.equal(table.count, 10);
  assert.equal(table.timescale, 48000);
  assert.equal(table.starts[10], 1024 * 9 + 1023);
  assert.deepEqual(Array.from(table.sizes), Array(10).fill(100));
  for (let i = 0; i < 10; i++) assert.equal(bytes.readUInt32BE(table.offsets[i]), i);
  assert.equal(Buffer.from(table.stsd).subarray(4, 8).toString('latin1'), 'stsd');
});

test('22MB·20분 이하는 나누지 않고, 정확히 경계인 파일도 그대로 둔다', async () => {
  const small = file(mp4({ count: 40 }));
  assert.deepEqual(await Split.prepare(small, { maxBytes: small.size }), { kind: 'whole' });
  // 길이 경계: 10초 상한에 딱 맞는 480,000틱(48kHz 10초)은 그대로, 1틱 넘으면 나눈다.
  const exact = file(mp4({ count: 10, durationOf: () => 48000 }));
  assert.deepEqual(await Split.prepare(exact, { partMaxSeconds: 10 }), { kind: 'whole' });
  const over = file(mp4({ count: 10, durationOf: i => (i === 9 ? 48001 : 48000) }));
  assert.equal((await Split.prepare(over, { partMaxSeconds: 10 })).kind, 'split');
});

test('20분을 넘으면 22MB 이하여도 20분 이하의 같은 길이로 나눈다', async () => {
  // 사용자 파일처럼 3,612.98초짜리를 실제 상한(20분)으로 나누면 약 903초씩 네 조각이다.
  const count = 169361, durationOf = i => (i % 63 === 62 ? 1023 : 1024), sizeOf = () => 4;
  const bytes = mp4({ count, durationOf, sizeOf });
  const result = await Split.prepare(file(bytes));
  assert.equal(result.kind, 'split');
  assert.equal(result.parts.length, 4);
  for (const s of result.seconds) assert.ok(s > 902 && s <= 1200, `조각 길이 ${s}`);
  assert.ok(Math.max(...result.seconds) - Math.min(...result.seconds) < 0.05, JSON.stringify(result.seconds));
  await assertCovers(result.parts, count, durationOf, sizeOf);
});

test('22MB를 넘으면 20분 안이어도 머리말을 더한 실제 크기가 상한 안이 되게 나눈다', async () => {
  const sizeOf = i => 300 + (i % 7) * 50;
  const bytes = mp4({ count: 400, sizeOf });
  const maxBytes = 30000;
  const result = await Split.prepare(file(bytes), { maxBytes });
  assert.equal(result.kind, 'split');
  for (const part of result.parts) assert.ok(part.size <= maxBytes, `조각 크기 ${part.size}`);
  assert.ok(result.parts.length >= Math.ceil(bytes.length / maxBytes));
  await assertCovers(result.parts, 400, () => 1024, sizeOf);
});

test('조각은 ftyp으로 시작하는 audio/mp4이고 원래 소리 설명(stsd)을 그대로 쓰며 이름에 번호를 붙인다', async () => {
  const original = file(mp4({ count: 30 }), '통화 녹음.m4a');
  const source = await Split.read(original);
  const result = await Split.prepare(original, { partMaxSeconds: 0.2 });
  assert.equal(result.kind, 'split');
  assert.deepEqual(result.parts.map(p => p.name), result.parts.map((_, i) => `통화 녹음-${String(i + 1).padStart(3, '0')}.m4a`));
  for (const part of result.parts) {
    const head = Buffer.from(await part.slice(0, 12).arrayBuffer());
    assert.equal(head.subarray(4, 8).toString('latin1'), 'ftyp');
    assert.equal(part.type, 'audio/mp4');
    const table = await Split.read(part);
    assert.deepEqual(Buffer.from(table.stsd), Buffer.from(source.stsd));
    assert.equal(table.timescale, 48000);
  }
});

test('목차가 앞에 있든 뒤에 있든, 64비트 상자 크기와 co64 묶음표도 읽어 나눈다', async () => {
  for (const options of [{ moovFirst: true }, { largeMdat: true }, { co64: true }, { moovFirst: true, co64: true, largeMdat: true }]) {
    const result = await Split.prepare(file(mp4({ count: 50, ...options })), { partMaxSeconds: 0.5 });
    assert.equal(result.kind, 'split', JSON.stringify(options));
    await assertCovers(result.parts, 50);
  }
});

test('묶음이 여러 개이고 사이에 다른 자료가 끼어 있어도 표본만 순서대로 옮긴다', async () => {
  const sizeOf = i => 80 + i;
  const result = await Split.prepare(file(mp4({ count: 45, perChunk: 7, gap: 33, sizeOf })), { partMaxSeconds: 0.3 });
  assert.equal(result.kind, 'split');
  await assertCovers(result.parts, 45, () => 1024, sizeOf);
});

test('영상 트랙이 먼저 있어도 첫 소리 트랙만 담고, 편집 목록은 무시한다', async () => {
  for (const options of [{ videoFirst: true }, { elst: true }]) {
    const result = await Split.prepare(file(mp4({ count: 30, ...options }), '화면 녹화.mp4'), { partMaxSeconds: 0.2 });
    assert.equal(result.kind, 'split', JSON.stringify(options));
    assert.match(result.parts[0].name, /^화면 녹화-001\.m4a$/);
    await assertCovers(result.parts, 30);
  }
});

test('나눌 수 없는 형식은 22MB가 넘으면 거절하고, 22MB 이하면 지금처럼 그대로 둔다', async () => {
  const cases = {
    '조각형 MP4': { fragmented: true },
    'AAC 아닌 MP4 소리(MP3)': { objectType: 0x69 },
    'ALAC': { codec: 'alac' },
    '표본 순서표(ctts)': { ctts: true },
    '소리 설명 둘': { entries: [mp4a(), mp4a()] },
    '작은 크기표(stz2)': { stz2: true },
    '두 번째 소리 설명을 쓰는 묶음': { sdi: 2 },
  };
  for (const [name, options] of Object.entries(cases)) {
    const bytes = mp4({ count: 30, ...options });
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length, partMaxSeconds: 0.2 }), { kind: 'whole' }, name);
  }
});

test('목차가 없거나 깨진 파일과 표가 파일 밖을 가리키는 파일도 같은 규칙으로 다룬다', async () => {
  const head = Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypM4A '), 0, 0, 0, 0, ...Buffer.from('M4A isom')]);
  const truncated = mp4({ count: 30 }).subarray(0, -10);
  // 묶음 위치표(stco)의 첫 값을 파일 끝 너머로 옮긴다. 상자 크기는 그대로라 위치표 검사에서만 걸린다.
  const outside = mp4({ count: 30, moovFirst: true });
  const stco = outside.indexOf('stco');
  outside.writeUInt32BE(outside.readUInt32BE(stco + 12) + 1_000_000, stco + 12);
  for (const [name, bytes] of [['머리만 있음', head], ['끝이 잘림', truncated], ['표본이 파일 밖', outside]]) {
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length }), { kind: 'whole' }, name);
  }
});

test('4시간이 넘으면 나누지 않고 거절한다', async () => {
  // 1초 단위 시간 척도에서 표본 하나를 1분으로 두면 241개가 4시간 1분이다.
  const long = file(mp4({ count: 241, timescale: 1000, durationOf: () => 60000 }));
  assert.deepEqual(await Split.prepare(long), { kind: 'tooLong' });
  const fourHours = file(mp4({ count: 240, timescale: 1000, durationOf: () => 60000 }));
  const result = await Split.prepare(fourHours);
  assert.equal(result.kind, 'split');
  assert.equal(result.parts.length, 12);
});

test('표본 하나가 크기 상한보다 크면 나눌 수 없는 것으로 본다', async () => {
  const bytes = mp4({ count: 5, sizeOf: () => 5000 });
  assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: 4000 }), { kind: 'unsplittable' });
});

test('소리 바이트는 읽지 않고 상자 머리와 목차만 읽는다', async () => {
  const bytes = mp4({ count: 2000, sizeOf: () => 500 });
  let read = 0;
  class CountingFile extends File {
    slice(...args) { const part = super.slice(...args); return { size: part.size, arrayBuffer: async () => { read += part.size; return part.arrayBuffer(); } }; }
    arrayBuffer() { read += this.size; return super.arrayBuffer(); }
  }
  const table = await Split.read(new CountingFile([bytes], '큰 녹음.m4a'));
  assert.equal(table.count, 2000);
  assert.ok(read < 2000 * 500 / 20, `읽은 바이트 ${read}`);
});

test('묶음이 소리 영역(mdat) 밖을 가리키거나 서로 겹치면 나눌 수 없는 것으로 보고, 크기 0인 마지막 mdat은 읽는다', async () => {
  const inside = mp4({ count: 30, moovFirst: true, perChunk: 10 });
  const stco = inside.indexOf('stco');
  // 첫 묶음 위치를 목차(moov) 안의 32로 옮긴다. 파일 안이지만 소리 영역이 아니다.
  const intoMoov = Buffer.from(inside);
  intoMoov.writeUInt32BE(32, stco + 12);
  // 둘째 묶음을 첫 묶음과 100바이트 뒤에서 시작하게 옮겨 두 묶음이 겹치게 한다.
  const overlap = Buffer.from(inside);
  overlap.writeUInt32BE(overlap.readUInt32BE(stco + 12) + 100, stco + 16);
  for (const [name, bytes] of [['목차를 가리킴', intoMoov], ['묶음이 겹침', overlap]]) {
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length, partMaxSeconds: 0.2 }), { kind: 'whole' }, name);
  }
  const toEnd = await Split.prepare(file(mp4({ count: 30, moovFirst: true, mdatToEnd: true })), { partMaxSeconds: 0.2 });
  assert.equal(toEnd.kind, 'split');
  await assertCovers(toEnd.parts, 30);
});

test('소리 설명이 가리키는 데이터 참조는 이 파일 안이어야 하고, 조각에는 1번 참조로 고쳐 쓴다', async () => {
  const second = await Split.prepare(file(mp4({ count: 30, dataReference: 2, dref: ['external', 'self'] })), { partMaxSeconds: 0.2 });
  assert.equal(second.kind, 'split');
  for (const part of second.parts) assert.equal(Buffer.from((await Split.read(part)).stsd).readUInt16BE(30), 1);
  // stsd 머리 16바이트 뒤 소리 설명 머리 8바이트와 예약 6바이트 다음이 데이터 참조 번호다.
  await assertCovers(second.parts, 30);
  for (const [name, options] of [['다른 파일을 가리킴', { dref: ['external'] }], ['없는 참조 번호', { dataReference: 3, dref: ['self'] }], ['참조표 없이 2번', { dataReference: 2, dref: null }]]) {
    const bytes = mp4({ count: 30, ...options });
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
  }
  assert.equal((await Split.prepare(file(mp4({ count: 30, dref: null })), { partMaxSeconds: 0.2 })).kind, 'split', '참조표가 없어도 1번이면 이 파일 안으로 본다');
});

test('16바이트 머리(64비트 크기)의 소리 설명도 크기 칸을 지키고 참조 번호만 1로 고쳐 쓴다', async () => {
  const result = await Split.prepare(file(mp4({ count: 30, largeEntry: true, dataReference: 2, dref: ['external', 'self'] })), { partMaxSeconds: 0.2 });
  assert.equal(result.kind, 'split');
  for (const part of result.parts) {
    const stsd = Buffer.from((await Split.read(part)).stsd);
    // stsd 머리 16바이트 뒤 소리 설명은 크기 칸 1, 형식, 64비트 크기(16바이트 머리) 다음 예약 6바이트 뒤가 참조 번호다.
    assert.equal(stsd.readUInt32BE(16), 1);
    assert.equal(Number(stsd.readBigUInt64BE(24)), stsd.length - 16);
    assert.equal(stsd.readUInt16BE(16 + 16 + 6), 1);
  }
  await assertCovers(result.parts, 30);
});

test('표본 크기가 0인 묶음도 위치를 검사하고, 소리 바이트가 하나도 없는 트랙은 나누지 않는다', async () => {
  // 표본 크기가 모두 0이고 첫 묶음 위치가 파일 끝 밖인 입력, 위치는 맞지만 소리 바이트가 없는 입력
  const outside = mp4({ count: 30, sizeOf: () => 0, moovFirst: true, perChunk: 10 });
  const stco = outside.indexOf('stco');
  outside.writeUInt32BE(outside.length + 1000, stco + 12);
  const silent = mp4({ count: 30, sizeOf: () => 0 });
  for (const [name, bytes] of [['빈 묶음이 파일 밖', outside], ['소리 바이트 없음', silent]]) {
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length, partMaxSeconds: 0.2 }), { kind: 'whole' }, name);
  }
});

test('기술자 길이가 네 바이트 안에서 끝나지 않거나 선언보다 많은 소리 설명이 있으면 나누지 않고, 끝의 0 채움은 허용한다', async () => {
  for (const [name, options] of [['끝나지 않는 기술자 길이', { endlessLength: true }], ['선언보다 많은 소리 설명', { stsdCount: 1, entries: [mp4a(), mp4a()] }]]) {
    const bytes = mp4({ count: 30, ...options });
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
  }
  const padded = await Split.prepare(file(mp4({ count: 30, stsdTrailing: Buffer.alloc(4) })), { partMaxSeconds: 0.2 });
  assert.equal(padded.kind, 'split');
  const stsd = Buffer.from((await Split.read(padded.parts[0])).stsd);
  assert.equal(stsd.readUInt32BE(0), 16 + stsd.readUInt32BE(16), '조각의 stsd에는 선언한 설명 하나만 담는다');
});

test('MPEG-4 오디오(0x40)는 AAC 계열 형식만 나누고, MPEG-2 AAC는 형식 정보 없이도 나눈다', async () => {
  for (const aot of [1, 2, 4, 5, 29]) assert.equal((await Split.prepare(file(mp4({ count: 30, aot })), { partMaxSeconds: 0.2 })).kind, 'split', `AOT ${aot}`);
  for (const objectType of [0x66, 0x67, 0x68]) assert.equal((await Split.prepare(file(mp4({ count: 30, objectType, noSpecific: true })), { partMaxSeconds: 0.2 })).kind, 'split', `MPEG-2 AAC ${objectType}`);
  for (const [name, options] of [['CELP(8)', { aot: 8 }], ['USAC(42)', { aot: 42 }], ['형식 정보 없음', { noSpecific: true }]]) {
    const bytes = mp4({ count: 30, ...options });
    assert.deepEqual(await Split.prepare(file(bytes), { maxBytes: bytes.length - 1 }), { kind: 'unsplittable' }, name);
  }
});

test('안내 문구는 파일 이름을 넣고, 이름이 없으면 고른 파일이라고 부른다', () => {
  assert.equal(Split.messages.unsplittable('통화.m4a'), '‘통화.m4a’ 파일은 22MB가 넘는데 나눌 수 없는 형식입니다. 22MB 이하 파일만 불러올 수 있습니다.');
  assert.equal(Split.messages.tooLong('통화.m4a'), '‘통화.m4a’ 파일은 4시간이 넘어 불러올 수 없습니다.');
  assert.equal(Split.messages.tooBig('회의.webm'), '‘회의.webm’ 파일은 22MB가 넘어 불러올 수 없습니다. 22MB가 넘는 파일은 m4a·mp4(AAC) 녹음만 나눠서 불러올 수 있습니다.');
  assert.equal(Split.messages.tooLong(' '), '‘고른 파일’ 파일은 4시간이 넘어 불러올 수 없습니다.');
});
