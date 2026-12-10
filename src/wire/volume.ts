import { createHash } from "node:crypto";
import { concatenate, crc32, FormatError, Reader, Writer } from "./bytes.js";
import { codes, decodeFrame, frameBytes, readHeader, type Frame } from "./frame.js";
import type { Span } from "./stream.js";

export const VOLUME_MARKER = Uint8Array.of(0x51, 0x5a, 0x56, 0x1d);
export const VOLUME_FORMAT_REVISION = 1;
export const FINAL_FLAG = 1;
export const VOLUME_HEADER_BYTES = 80;
export const VOLUME_TRAILER_BYTES = 44;
export const VOLUME_OVERHEAD_BYTES = VOLUME_HEADER_BYTES + VOLUME_TRAILER_BYTES;
export const ZERO_PREVIOUS = new Uint8Array(32);

export interface VolumeHeader {
  final: boolean;
  index: number;
  machine: number;
  bookKey: Uint8Array;
  previous: Uint8Array;
}
export interface VolumeTrailer {
  frames: number;
  totalFrames: number;
  proof: Uint8Array;
}
export interface VolumeFrame {
  frame: Frame;
  span: Span;
}
export interface ParsedVolume {
  header: VolumeHeader;
  trailer: VolumeTrailer;
  frames: VolumeFrame[];
}

function checkDigestBytes(value: Uint8Array, field: string): Uint8Array {
  if (value.length !== 32) {
    throw new FormatError("VOLUME_LINK", field + "须为 32 字节");
  }
  return value;
}

function isZero(bytes: Uint8Array): boolean {
  return bytes.every(value => value === 0);
}

export function volumeDigest(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export function encodeVolume(header: VolumeHeader, frames: readonly Uint8Array[],
                             trailer: VolumeTrailer): Uint8Array {
  checkDigestBytes(header.bookKey, "册标识");
  checkDigestBytes(header.previous, "前卷摘要");
  checkDigestBytes(trailer.proof, "衔接证明");
  if (frames.length === 0 || frames.length !== trailer.frames || trailer.totalFrames < trailer.frames) {
    throw new FormatError("VOLUME_FRAMES", "卷内凭证数与卷尾登记不符");
  }
  if (header.machine === 0 || !Number.isInteger(header.index) || header.index < 0 || header.index > 0xffff) {
    throw new FormatError("VOLUME_HEADER", "分卷卷头字段无效");
  }
  if ((header.index === 0) !== isZero(header.previous)) {
    throw new FormatError("VOLUME_LINK", "首卷不得声明前卷，续卷必须声明前卷");
  }
  const fixed = new Writer(VOLUME_HEADER_BYTES - 8);
  fixed.u8(VOLUME_FORMAT_REVISION);
  fixed.u8(header.final ? FINAL_FLAG : 0);
  fixed.u16(header.index);
  fixed.u32(header.machine);
  fixed.raw(header.bookKey);
  fixed.raw(header.previous);
  const fields = fixed.finish();
  const headSum = new Writer(4);
  headSum.u32(crc32(fields));
  const tail = new Writer(VOLUME_TRAILER_BYTES - 4);
  tail.u32(trailer.frames);
  tail.u32(trailer.totalFrames);
  tail.raw(trailer.proof);
  const tailFields = tail.finish();
  const tailSum = new Writer(4);
  tailSum.u32(crc32(tailFields));
  return concatenate([VOLUME_MARKER, fields, headSum.finish(), ...frames, tailFields, tailSum.finish()]);
}

export function decodeVolume(bytes: Uint8Array): ParsedVolume {
  if (bytes.length < VOLUME_OVERHEAD_BYTES) {
    throw new FormatError("VOLUME_SHORT", "分卷长度不足，不是完整存储卡");
  }
  if (!VOLUME_MARKER.every((value, index) => bytes[index] === value)) {
    throw new FormatError("MARKER", "分卷标记不一致");
  }
  const head = new Reader(bytes.subarray(4, VOLUME_HEADER_BYTES - 4));
  const revision = head.u8();
  const flags = head.u8();
  const index = head.u16();
  const machine = head.u32();
  const bookKey = Uint8Array.from(head.raw(32));
  const previous = Uint8Array.from(head.raw(32));
  const headSum = new Reader(bytes.subarray(VOLUME_HEADER_BYTES - 4, VOLUME_HEADER_BYTES)).u32();
  if (crc32(bytes.subarray(4, VOLUME_HEADER_BYTES - 4)) !== headSum) {
    throw new FormatError("VOLUME_HEADER_SUM", "分卷卷头校验失败");
  }
  if (revision !== VOLUME_FORMAT_REVISION) {
    throw new FormatError("VOLUME_REVISION", "分卷格式版本不受支持");
  }
  if ((flags & ~FINAL_FLAG) !== 0 || machine === 0) {
    throw new FormatError("VOLUME_HEADER", "分卷卷头字段无效");
  }
  if ((index === 0) !== isZero(previous)) {
    throw new FormatError("VOLUME_LINK", "首卷不得声明前卷，续卷必须声明前卷");
  }
  const tailStart = bytes.length - VOLUME_TRAILER_BYTES;
  const tail = new Reader(bytes.subarray(tailStart, bytes.length - 4));
  const frameCount = tail.u32();
  const totalFrames = tail.u32();
  const proof = Uint8Array.from(tail.raw(32));
  const tailSum = new Reader(bytes.subarray(bytes.length - 4)).u32();
  if (crc32(bytes.subarray(tailStart, bytes.length - 4)) !== tailSum) {
    throw new FormatError("VOLUME_TRAILER_SUM", "分卷卷尾校验失败");
  }
  const frames: VolumeFrame[] = [];
  let position = VOLUME_HEADER_BYTES;
  while (position < tailStart) {
    const frameHeader = readHeader(bytes.subarray(position, tailStart));
    const length = frameBytes(frameHeader);
    if (position + length > tailStart) {
      throw new FormatError("VOLUME_FRAMES", "卷内凭证越过卷尾");
    }
    const frame = decodeFrame(bytes.subarray(position, position + length), frameHeader);
    frames.push({ frame, span: { start: position, end: position + length } });
    position += length;
  }
  if (frames.length === 0 || frames.length !== frameCount || totalFrames < frameCount) {
    throw new FormatError("VOLUME_FRAMES", "卷内凭证数与卷尾登记不符");
  }
  const seals = frames.filter(({ frame }) => frame.header.kind === codes.seal);
  const lastIsSeal = frames[frames.length - 1]!.frame.header.kind === codes.seal;
  const final = (flags & FINAL_FLAG) !== 0;
  if (seals.length > 1 || (seals.length === 1 && !lastIsSeal) || final !== lastIsSeal) {
    throw new FormatError("VOLUME_FINAL", "末卷标记与封册凭证不一致");
  }
  return { header: { final, index, machine, bookKey, previous },
    trailer: { frames: frameCount, totalFrames, proof }, frames };
}
