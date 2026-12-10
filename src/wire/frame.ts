import { concatenate, crc32, FormatError, Reader, Writer } from "./bytes.js";
import { MAX_PLAIN_BYTES, MAX_STORED_BYTES, pack, unpack } from "./packing.js";

export const MARKER = Uint8Array.of(0x51, 0x5a, 0x4a, 0x1d);
export const HEADER_BYTES = 24;
export const FOOTER_BYTES = 4;
export const MAX_FRAME_BYTES = HEADER_BYTES + MAX_STORED_BYTES + FOOTER_BYTES;

export const codes = {
  shift: 1,
  job: 2,
  correction: 3,
  void: 4,
  seal: 5,
} as const;

export interface Header {
  revision: 1 | 2;
  kind: number;
  machine: number;
  sequence: number;
  storedBytes: number;
  plainBytes: number;
  packed: boolean;
}
export interface Frame {
  header: Header;
  plain: Uint8Array;
}

export function startsWithMarker(bytes: Uint8Array, at = 0): boolean {
  return MARKER.every((value, i) => bytes[at + i] === value);
}

export function readHeader(bytes: Uint8Array): Header {
  if (bytes.length < HEADER_BYTES) {
    throw new FormatError("HEADER_SHORT", "凭证帧头不完整");
  }
  if (!startsWithMarker(bytes)) {
    throw new FormatError("MARKER", "凭证标记不一致");
  }
  const reader = new Reader(bytes.subarray(4, HEADER_BYTES));
  const revision = reader.u8();
  const kind = reader.u8();
  const flags = reader.u8();
  const reserved = reader.u8();
  const machine = reader.u32();
  const sequence = reader.u32();
  const storedBytes = reader.u16();
  const plainBytes = reader.u16();
  const checksum = reader.u32();
  if (checksum !== crc32(bytes.subarray(4, 20))) {
    throw new FormatError("HEADER_CHECKSUM", "凭证帧头校验失败");
  }
  if (revision !== 1 && revision !== 2) {
    throw new FormatError("REVISION", "凭证帧版本不受支持");
  }
  if (kind === 0 || machine === 0 || sequence === 0 || reserved !== 0 || (flags & ~1) !== 0) {
    throw new FormatError("HEADER_FIELDS", "凭证帧头字段无效");
  }
  const packed = flags === 1;
  if (packed && revision !== 2) {
    throw new FormatError("HEADER_ENCODING", "旧记录只接受原始字节");
  }
  if (storedBytes > MAX_STORED_BYTES || plainBytes > MAX_PLAIN_BYTES || (!packed && storedBytes !== plainBytes)) {
    throw new FormatError("FRAME_LIMIT", "凭证帧长度不满足协议");
  }
  return { revision, kind, machine, sequence, storedBytes, plainBytes, packed };
}

export function frameBytes(header: Header): number {
  return HEADER_BYTES + header.storedBytes + FOOTER_BYTES;
}

export function decodeFrame(bytes: Uint8Array, header = readHeader(bytes)): Frame {
  if (bytes.length !== frameBytes(header)) {
    throw new FormatError("FRAME_LENGTH", "凭证帧长与登记长度不一致");
  }
  const transmitted = bytes.subarray(HEADER_BYTES, bytes.length - FOOTER_BYTES);
  const footer = new Reader(bytes.subarray(bytes.length - FOOTER_BYTES));
  if (footer.u32() !== crc32(transmitted)) {
    throw new FormatError("BODY_CHECKSUM", "凭证正文校验失败");
  }
  const plain = header.packed ? unpack(transmitted, header.plainBytes) : Uint8Array.from(transmitted);
  return { header, plain };
}

export function encodeFrame(input: Pick<Header, "revision" | "kind" | "machine" | "sequence">,
                            plain: Uint8Array): Uint8Array {
  if (plain.length > MAX_PLAIN_BYTES) {
    throw new FormatError("PLAIN_LIMIT", "凭证正文超出大小上限");
  }
  const alternative = input.revision === 2 ? pack(plain) : plain;
  const packed = alternative.length < plain.length;
  const stored = packed ? alternative : plain;
  const fields = new Writer(16);
  fields.u8(input.revision);
  fields.u8(input.kind);
  fields.u8(Number(packed));
  fields.u8(0);
  fields.u32(input.machine);
  fields.u32(input.sequence);
  fields.u16(stored.length);
  fields.u16(plain.length);
  const fixed = fields.finish();
  const headerChecksum = new Writer(4);
  headerChecksum.u32(crc32(fixed));
  const bodyChecksum = new Writer(4);
  bodyChecksum.u32(crc32(stored));
  const header = concatenate([MARKER, fixed, headerChecksum.finish()]);
  readHeader(header);
  return concatenate([header, stored, bodyChecksum.finish()]);
}
