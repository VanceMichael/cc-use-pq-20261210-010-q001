import { createReadStream } from "node:fs";
import { ArchiveReader, type AuditEvent, type ClosedShift } from "../audit/archive.js";
import { FormatError } from "../wire/bytes.js";

export async function* receive(input: AsyncIterable<Uint8Array>): AsyncGenerator<AuditEvent, number> {
  const reader = new ArchiveReader();
  for await (const chunk of input) {
    yield* reader.push(chunk);
  }
  yield* reader.finish();
  return reader.decoder.peakPending;
}

export interface ComparisonInput {
  closed: ClosedShift[];
  totalDiagnostics: number;
}

export const MAX_COMPARISON_SHIFTS = 512;
export const MAX_COMPARISON_TICKETS = 40000;

export async function comparisonInput(file: string): Promise<ComparisonInput> {
  const stream = createReadStream(file, { highWaterMark: 16384 });
  const closed: ClosedShift[] = [];
  let totalDiagnostics = 0;
  let tickets = 0;
  for await (const event of receive(byteChunks(stream))) {
    if (event.kind === "notice") {
      totalDiagnostics++;
      continue;
    }
    tickets += event.bill.tickets.length;
    if (closed.length >= MAX_COMPARISON_SHIFTS || tickets > MAX_COMPARISON_TICKETS) {
      throw new FormatError("COMPARE_LIMIT", "对读文件包含的封册记录超出上限");
    }
    closed.push(event);
  }
  return { closed, totalDiagnostics };
}

export async function* byteChunks(source: AsyncIterable<unknown>): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array)) {
      throw new FormatError("INPUT_BYTES", "输入流必须提供字节");
    }
    yield chunk;
  }
}
