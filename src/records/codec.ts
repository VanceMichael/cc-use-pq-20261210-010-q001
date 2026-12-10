import { FormatError, Reader, Writer } from "../wire/bytes.js";
import { codes, encodeFrame, type Frame } from "../wire/frame.js";
import { MAX_PLAIN_BYTES } from "../wire/packing.js";
import { checkIdentity, checkDetails, checkShift, knownOperation, operationNumber, type JobDetails, type Record } from "./model.js";

const COMMON_TEXT = 80;
const NOTE_TEXT = 180;

function readIdentity(reader: Reader, field: string): string {
  return checkIdentity(reader.text(24), field);
}

function writeIdentity(writer: Writer, value: string, field: string): void {
  writer.text(checkIdentity(value, field), 24);
}

function readDetails(reader: Reader, revision: number): JobDetails {
  const plot = readIdentity(reader, "地块编号");
  const operation = knownOperation(reader.u8());
  const areaMilli = revision === 1 ? reader.u16() * 10 : reader.u32();
  const minutes = reader.u16();
  const feeCents = reader.u32();
  let note: string | undefined;
  if (revision === 2) {
    const mask = reader.u8();
    if (mask !== 0 && mask !== 1) {
      throw new FormatError("FIELD_MASK", "凭证扩展字段标记无效");
    }
    if (mask === 1) {
      note = reader.text(NOTE_TEXT);
    }
  }
  const record = { plot, operation, areaMilli, minutes, feeCents, ...(note !== undefined ? { note } : {}) };
  checkDetails(record);
  return record;
}

function writeDetails(writer: Writer, value: JobDetails, revision: number): void {
  checkDetails(value);
  writeIdentity(writer, value.plot, "地块编号");
  writer.u8(operationNumber(value.operation));
  if (revision === 1) {
    if (value.areaMilli % 10 !== 0 || value.note !== undefined) {
      throw new FormatError("DOWNGRADE", "凭证含旧版本不能无损容纳的面积或备注");
    }
    writer.u16(value.areaMilli / 10);
  } else {
    writer.u32(value.areaMilli);
  }
  writer.u16(value.minutes);
  writer.u32(value.feeCents);
  if (revision === 2) {
    writer.u8(value.note === undefined ? 0 : 1);
    if (value.note !== undefined) {
      writer.text(value.note, NOTE_TEXT);
    }
  }
}

export function decodeRecord(frame: Frame): Record {
  const { revision, kind } = frame.header;
  const reader = new Reader(frame.plain);
  let record: Record;
  switch (kind) {
    case codes.shift:
      record = checkShift({ kind: "shift", station: readIdentity(reader, "服务站编号"),
        day: reader.u32(), tariff: reader.u16(), operator: reader.text(COMMON_TEXT) });
      break;
    case codes.job:
      record = { kind: "job", ticket: readIdentity(reader, "作业编号"), ...readDetails(reader, revision) };
      break;
    case codes.correction: {
      const ticket = readIdentity(reader, "作业编号");
      const previousSequence = reader.u32();
      const reason = reader.text(COMMON_TEXT);
      record = { kind: "correction", ticket, previousSequence, reason, ...readDetails(reader, revision) };
      break;
    }
    case codes.void:
      record = { kind: "void", ticket: readIdentity(reader, "作业编号"),
        previousSequence: reader.u32(), reason: reader.text(COMMON_TEXT) };
      break;
    case codes.seal:
      record = { kind: "seal", count: reader.u32(), proof: reader.raw(32) };
      break;
    default:
      if (kind < 128) {
        throw new FormatError("RECORD_KIND", "未知必读凭证类别");
      }
      return { kind: "unlisted", code: kind, content: frame.plain };
  }
  reader.done();
  return record;
}

export function encodeRecord(value: Record, revision: 1 | 2): { kind: number; bytes: Uint8Array } {
  const writer = new Writer(MAX_PLAIN_BYTES);
  switch (value.kind) {
    case "shift":
      checkShift(value);
      writeIdentity(writer, value.station, "服务站编号");
      writer.u32(value.day);
      writer.u16(value.tariff);
      writer.text(value.operator, COMMON_TEXT);
      break;
    case "job":
      writeIdentity(writer, value.ticket, "作业编号");
      writeDetails(writer, value, revision);
      break;
    case "correction":
      writeIdentity(writer, value.ticket, "作业编号");
      writer.u32(value.previousSequence);
      writer.text(value.reason, COMMON_TEXT);
      writeDetails(writer, value, revision);
      break;
    case "void":
      writeIdentity(writer, value.ticket, "作业编号");
      writer.u32(value.previousSequence);
      writer.text(value.reason, COMMON_TEXT);
      break;
    case "seal":
      if (value.proof.length !== 32) {
        throw new FormatError("PROOF_LENGTH", "封册证明须为 32 字节");
      }
      writer.u32(value.count);
      writer.raw(value.proof);
      break;
    case "unlisted":
      if (value.code < 128 || value.code > 255) {
        throw new FormatError("RECORD_KIND", "可选凭证使用保留类别范围");
      }
      writer.raw(value.content);
      return { kind: value.code, bytes: writer.finish() };
  }
  return { kind: codes[value.kind], bytes: writer.finish() };
}

export function issue(value: Record, machine: number, sequence: number, revision: 1 | 2): Uint8Array {
  const encoded = encodeRecord(value, revision);
  return encodeFrame({ machine, sequence, revision, kind: encoded.kind }, encoded.bytes);
}
