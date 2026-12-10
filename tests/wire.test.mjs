import { test } from "node:test";
import assert from "node:assert/strict";
import { concatenate, crc32, Reader, Writer } from "../dist/wire/bytes.js";
import { decodeFrame, encodeFrame, HEADER_BYTES, MAX_FRAME_BYTES, readHeader } from "../dist/wire/frame.js";
import { pack, unpack, MAX_PLAIN_BYTES } from "../dist/wire/packing.js";
import { StreamDecoder } from "../dist/wire/stream.js";
import { decodeRecord, issue } from "../dist/records/codec.js";

const encoder = new TextEncoder();
const sequence = (n) => Uint8Array.from({ length: n }, (_, i) => (17 * i + 11) % 251);
const sample = { kind: "shift", station: "EAST", day: 20261210, tariff: 875, operator: "宋师傅" };
const frame = (n) => issue(sample, 6, n, 2);
const error = (code) => (e) => e?.code === code;

function byChunks(bytes, sizes) {
  const reader = new StreamDecoder();
  const events = [];
  let offset = 0;
  let cursor = 0;
  while (offset < bytes.length) {
    const size = sizes[cursor++ % sizes.length];
    events.push(...reader.push(bytes.subarray(offset, offset + size)));
    offset += size;
  }
  events.push(...reader.finish());
  assert.ok(reader.peakPending <= MAX_FRAME_BYTES);
  return events;
}

test("二进制整数和中文文本的长度以协议为准", () => {
  const writer = new Writer(100);
  writer.u8(234);
  writer.u16(46500);
  writer.u32(3750000000);
  writer.i32(-9000);
  writer.text("田间作业", 16);
  const bytes = writer.finish();
  assert.equal(bytes[11], 12);
  const reader = new Reader(bytes);
  assert.equal(reader.u8(), 234);
  assert.equal(reader.u16(), 46500);
  assert.equal(reader.u32(), 3750000000);
  assert.equal(reader.i32(), -9000);
  assert.equal(reader.text(12), "田间作业");
  assert.equal(reader.remaining, 0);
  reader.done();
});

test("文本拒绝空字段、组合写法和越过字节上限", () => {
  assert.throws(() => new Writer(8).text("", 8), error("TEXT"));
  assert.throws(() => new Writer(8).text("沄\u0007", 8), error("TEXT"));
  assert.throws(() => new Writer(8).text("e\u0301", 8), error("TEXT"));
  assert.throws(() => new Writer(8).text("东丘", 5), error("RANGE"));
  assert.throws(() => new Reader(Uint8Array.of(1, 0xe7)).text(4), error("UTF8"));
  assert.throws(() => new Reader(Uint8Array.of(4, 65)).text(8), error("RANGE"));
});

test("读写不能穿过当前子缓冲区", () => {
  const original = new Uint8Array(16).fill(0xea);
  const slice = original.subarray(6, 11);
  const reader = new Reader(slice);
  assert.equal(reader.raw(4)[0], 0xea);
  assert.throws(() => reader.u16(), error("RANGE"));
  assert.throws(() => reader.done(), error("TRAILING"));
  assert.throws(() => new Writer(2).u32(1), error("RANGE"));
  assert.throws(() => new Writer(3).u8(256), error("RANGE"));
  assert.equal(crc32(encoder.encode("123456789")), 0xcbf43926);
});

test("字面段和重复段按最大边界交替无损转换", () => {
  for (const length of [1, 2, 3, 127, 128, 129, 130, 131, 259, 260, 261]) {
    const input = concatenate([sequence(length), new Uint8Array(length).fill(252), sequence(length)]);
    const packed = pack(input);
    assert.deepEqual(unpack(packed, length * 3), input);
    if (length >= 127) {
      assert.ok(packed.length < input.length);
    }
  }
  assert.deepEqual(unpack(pack(new Uint8Array()), 0), new Uint8Array());
  const maximum = new Uint8Array(MAX_PLAIN_BYTES).fill(22);
  assert.deepEqual(unpack(pack(maximum), maximum.length), maximum);
  assert.throws(() => pack(new Uint8Array(MAX_PLAIN_BYTES + 1)), error("PLAIN_LIMIT"));
});

test("不完整的普通归档片段不能产生部分展开结果", () => {
  assert.throws(() => unpack(Uint8Array.of(0x82), 5), error("PACK_TRUNCATED"));
  assert.throws(() => unpack(Uint8Array.of(9, 65), 10), error("PACK_TRUNCATED"));
  assert.throws(() => unpack(Uint8Array.of(0x82, 21), 6), error("PACK_LENGTH"));
  assert.throws(() => unpack(Uint8Array.of(0x82, 21), 4), error("PACK_LENGTH"));
  assert.throws(() => unpack(Uint8Array.of(2, 8, 9, 10), 2), error("PACK_LENGTH"));
  assert.throws(() => unpack(new Uint8Array(), -1), error("PLAIN_LIMIT"));
});

test("版本二仅在更短时选用紧凑表示", () => {
  const full = new Uint8Array(200).fill(5);
  const base = { machine: 7, sequence: 3, kind: 128 };
  const a = encodeFrame({ ...base, revision: 1 }, full);
  const b = encodeFrame({ ...base, revision: 2 }, full);
  const c = encodeFrame({ ...base, revision: 2 }, sequence(200));
  assert.equal(readHeader(a).packed, false);
  assert.equal(readHeader(b).packed, true);
  assert.equal(readHeader(c).packed, false);
  assert.equal(a.length, 228);
  assert.equal(b.length, 32);
  assert.deepEqual(decodeFrame(a).plain, decodeFrame(b).plain);
  assert.deepEqual(decodeFrame(c).plain, sequence(200));
});

test("帧头缺片、传输校验和少字节都有不同诊断", () => {
  const packet = frame(1);
  const changed = packet.slice();
  changed[5] ^= 1;
  assert.throws(() => readHeader(packet.subarray(0, 15)), error("HEADER_SHORT"));
  assert.throws(() => readHeader(changed), error("HEADER_CHECKSUM"));
  assert.throws(() => decodeFrame(packet.subarray(0, packet.length - 1)), error("FRAME_LENGTH"));
  const body = packet.slice();
  body[HEADER_BYTES] ^= 1;
  assert.throws(() => decodeFrame(body), error("BODY_CHECKSUM"));
  assert.throws(() => encodeFrame({ revision: 2, machine: 0, sequence: 1, kind: 1 }, sequence(3)),
    error("HEADER_FIELDS"));
});

test("分块不能改变完整帧的来源区间及有效内容", () => {
  const one = frame(1);
  const two = frame(2);
  const input = concatenate([one, two]);
  const reference = byChunks(input, [input.length]);
  assert.deepEqual(byChunks(input, [1]), reference);
  assert.deepEqual(byChunks(input, [2, 3, 8, 1, 10]), reference);
  assert.deepEqual(byChunks(input, [4]), reference);
  assert.deepEqual(reference.map(x => x.location), [{ start: 0, end: one.length },
    { start: one.length, end: input.length }]);
  assert.deepEqual(reference.map(x => decodeRecord(x.value)), [sample, sample]);
});

test("不可识别的前缀、损伤帧和尾部半标记都保留物理区间", () => {
  const first = frame(1).slice();
  first[first.length - 6] ^= 2;
  const noise = Uint8Array.of(0, 23, 56, 1, 81);
  const tail = frame(4).subarray(0, 3);
  const bytes = concatenate([noise, first, frame(2), tail]);
  const events = byChunks(bytes, [1, 11, 2, 8, 3, 1, 50]);
  assert.deepEqual(byChunks(bytes, [bytes.length]), events);
  assert.deepEqual(events.map(x => x.code ?? x.value.header.sequence),
    ["UNRECOGNIZED_BYTES", "BODY_CHECKSUM", 2, "PARTIAL_MARKER"]);
  assert.deepEqual(events[0].location, { start: 0, end: noise.length });
  assert.deepEqual(events[1].location, { start: noise.length, end: noise.length + first.length });
  assert.deepEqual(events[3].location, { start: bytes.length - 3, end: bytes.length });
});

test("有尾部半写的帧不会误登记，结束操作可重复", () => {
  const decoder = new StreamDecoder();
  decoder.push(frame(1).subarray(0, HEADER_BYTES - 1));
  assert.deepEqual(decoder.finish().map(x => x.code), ["HEADER_SHORT"]);
  assert.deepEqual(decoder.finish(), []);
  assert.throws(() => decoder.push(frame(2)), error("ENDED"));
  const failedTail = byChunks(frame(3).subarray(0, HEADER_BYTES + 4), [14]);
  assert.equal(failedTail[0].sequence, 3);
  assert.equal(failedTail[0].machine, 6);
  assert.equal(failedTail[0].code, "BODY_SHORT");
});

test("大块连续无效字节以一个来源区间报告", () => {
  const skipped = new Uint8Array(MAX_FRAME_BYTES * 5 + 1).fill(33);
  const two = frame(2);
  const selected = concatenate([skipped, two]);
  const reference = byChunks(selected, [selected.length]);
  assert.deepEqual(byChunks(selected, [47, 3, 11]), reference);
  assert.equal(reference.length, 2);
  assert.equal(reference[0].code, "UNRECOGNIZED_BYTES");
  assert.equal(reference[0].location.end, skipped.length);
  assert.equal(reference[1].value.header.sequence, 2);
});
