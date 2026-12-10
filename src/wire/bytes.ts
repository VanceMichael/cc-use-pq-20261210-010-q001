export class FormatError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "FormatError";
  }
}

export const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const encodeText = new TextEncoder();

export function checkInt(value: number, min: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new FormatError("RANGE", field + " 超出范围");
  }
  return value;
}

export function readNormalizedText(bytes: Uint8Array): string {
  let value: string;
  try {
    value = utf8.decode(bytes);
  } catch {
    throw new FormatError("UTF8", "字符字段无法按 UTF-8 读取");
  }
  if (value.length === 0 || value.normalize("NFC") !== value || value.trim() !== value) {
    throw new FormatError("TEXT", "字符字段必须非空且为规范形式");
  }
  if (/\p{Cc}|\p{Cf}/u.test(value)) {
    throw new FormatError("TEXT", "字符字段包含禁止的控制字符");
  }
  return value;
}

export class Reader {
  private readonly view: DataView;
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  private take(length: number): number {
    checkInt(length, 0, this.remaining, "读取字节数");
    const start = this.offset;
    this.offset += length;
    return start;
  }

  u8(): number {
    return this.view.getUint8(this.take(1));
  }

  u16(): number {
    return this.view.getUint16(this.take(2), true);
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }

  i32(): number {
    return this.view.getInt32(this.take(4), true);
  }

  raw(length: number): Uint8Array {
    const start = this.take(length);
    return this.bytes.subarray(start, start + length);
  }

  text(limit: number): string {
    const length = this.u8();
    checkInt(length, 1, limit, "文本字节数");
    return readNormalizedText(this.raw(length));
  }

  done(): void {
    if (this.remaining !== 0) {
      throw new FormatError("TRAILING", "已知凭证出现多余字节");
    }
  }
}

export class Writer {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(limit: number) {
    this.bytes = new Uint8Array(limit);
    this.view = new DataView(this.bytes.buffer);
  }

  private take(length: number): number {
    checkInt(length, 0, this.bytes.length - this.offset, "写入字节数");
    const start = this.offset;
    this.offset += length;
    return start;
  }

  u8(value: number): void {
    this.view.setUint8(this.take(1), checkInt(value, 0, 255, "无符号字节"));
  }

  u16(value: number): void {
    this.view.setUint16(this.take(2), checkInt(value, 0, 65535, "双字节整数"), true);
  }

  u32(value: number): void {
    this.view.setUint32(this.take(4), checkInt(value, 0, 0xffffffff, "无符号整数"), true);
  }

  i32(value: number): void {
    this.view.setInt32(this.take(4), checkInt(value, -0x80000000, 0x7fffffff, "有符号整数"), true);
  }

  raw(bytes: Uint8Array): void {
    this.bytes.set(bytes, this.take(bytes.length));
  }

  text(value: string, limit: number): void {
    const encoded = encodeText.encode(value);
    if (readNormalizedText(encoded) !== value) {
      throw new FormatError("TEXT", "字符字段不能无损编码");
    }
    this.u8(checkInt(encoded.length, 1, limit, "文本字节数"));
    this.raw(encoded);
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.offset);
  }
}

const table = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let state = 0xffffffff;
  for (const value of bytes) {
    state = (state >>> 8) ^ table[(state ^ value) & 0xff]!;
  }
  return (state ^ 0xffffffff) >>> 0;
}

export function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, item) => total + item.length, 0));
  let position = 0;
  for (const item of parts) {
    result.set(item, position);
    position += item.length;
  }
  return result;
}
