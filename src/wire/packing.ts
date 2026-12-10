import { FormatError } from "./bytes.js";

export const MAX_PLAIN_BYTES = 8192;
export const MAX_STORED_BYTES = 8256;

function repeatLength(input: Uint8Array, start: number): number {
  const first = input[start];
  let size = 1;
  while (size < 130 && start + size < input.length && input[start + size] === first) {
    size++;
  }
  return size;
}

export function pack(input: Uint8Array): Uint8Array {
  if (input.length > MAX_PLAIN_BYTES) {
    throw new FormatError("PLAIN_LIMIT", "展开后凭证超出大小上限");
  }
  const out: number[] = [];
  let offset = 0;
  while (offset < input.length) {
    const repeated = repeatLength(input, offset);
    if (repeated >= 3) {
      out.push(0x80 | (repeated - 3), input[offset]!);
      offset += repeated;
      continue;
    }
    const start = offset++;
    while (offset < input.length && offset - start < 128) {
      if (repeatLength(input, offset) >= 3) {
        break;
      }
      offset++;
    }
    out.push(offset - start - 1);
    for (let index = start; index < offset; index++) {
      out.push(input[index]!);
    }
  }
  return Uint8Array.from(out);
}

export function unpack(input: Uint8Array, expected: number): Uint8Array {
  if (!Number.isInteger(expected) || expected < 0 || expected > MAX_PLAIN_BYTES || input.length > MAX_STORED_BYTES) {
    throw new FormatError("PLAIN_LIMIT", "凭证展开声明超限");
  }
  const out = new Uint8Array(expected);
  let source = 0;
  let target = 0;
  while (source < input.length) {
    const control = input[source++]!;
    if (control & 0x80) {
      const count = (control & 0x7f) + 3;
      if (source === input.length) {
        throw new FormatError("PACK_TRUNCATED", "重复段缺少待重复字节");
      }
      if (count > out.length - target) {
        throw new FormatError("PACK_LENGTH", "重复段与声明的展开长度不符");
      }
      out.fill(input[source++]!, target, target + count);
      target += count;
    } else {
      const count = control + 1;
      if (count > input.length - source) {
        throw new FormatError("PACK_TRUNCATED", "字面段没有完整写入");
      }
      if (count > out.length - target) {
        throw new FormatError("PACK_LENGTH", "字面段与声明的展开长度不符");
      }
      out.set(input.subarray(source, source + count), target);
      source += count;
      target += count;
    }
  }
  if (target !== out.length) {
    throw new FormatError("PACK_LENGTH", "展开内容未达到声明长度");
  }
  return out;
}
