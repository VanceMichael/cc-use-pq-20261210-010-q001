import { FormatError } from "./bytes.js";
import { decodeFrame, frameBytes, HEADER_BYTES, MARKER, MAX_FRAME_BYTES, readHeader, startsWithMarker } from "./frame.js";
import type { Frame, Header } from "./frame.js";

export interface CardRef {
  index: number;
  digest: string;
}
export interface Span {
  start: number;
  end: number;
  card?: CardRef;
}
export type WireEvent = { kind: "frame"; location: Span; value: Frame } |
  { kind: "notice"; location: Span; code: string; detail: string; machine?: number; sequence?: number };

class Window {
  private readonly bytes = new Uint8Array(MAX_FRAME_BYTES);
  private first = 0;
  private tail = 0;
  offset = 0;

  get size(): number {
    return this.tail - this.first;
  }

  view(): Uint8Array {
    return this.bytes.subarray(this.first, this.tail);
  }

  append(input: Uint8Array): number {
    if (this.tail === this.bytes.length && this.first !== 0) {
      this.bytes.copyWithin(0, this.first, this.tail);
      this.tail -= this.first;
      this.first = 0;
    }
    const count = Math.min(input.length, this.bytes.length - this.tail);
    this.bytes.set(input.subarray(0, count), this.tail);
    this.tail += count;
    return count;
  }

  discard(count: number): Span {
    const location = { start: this.offset, end: this.offset + count };
    this.first += count;
    this.offset += count;
    if (this.first === this.tail) {
      this.first = 0;
      this.tail = 0;
    }
    return location;
  }
}

function markerPrefixAtEnd(bytes: Uint8Array): number {
  for (let size = Math.min(bytes.length, MARKER.length - 1); size > 0; size--) {
    if (bytes.subarray(bytes.length - size).every((value, index) => value === MARKER[index])) {
      return size;
    }
  }
  return 0;
}

export class StreamDecoder {
  private readonly window = new Window();
  private skipped: Span | undefined;
  private finished = false;
  peakPending = 0;

  push(bytes: Uint8Array): WireEvent[] {
    if (this.finished) {
      throw new FormatError("ENDED", "输入已结束");
    }
    const events: WireEvent[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const count = this.window.append(bytes.subarray(offset));
      offset += count;
      this.peakPending = Math.max(this.peakPending, this.window.size);
      this.consume(events, false);
      if (count === 0) {
        throw new Error("输入窗口无法推进");
      }
    }
    return events;
  }

  finish(): WireEvent[] {
    if (this.finished) {
      return [];
    }
    this.finished = true;
    const events: WireEvent[] = [];
    this.consume(events, true);
    this.emitSkipped(events);
    return events;
  }

  private skip(count: number): void {
    if (count === 0) {
      return;
    }
    const location = this.window.discard(count);
    this.skipped = { start: this.skipped?.start ?? location.start, end: location.end };
  }

  private emitSkipped(events: WireEvent[]): void {
    if (this.skipped) {
      events.push({ kind: "notice", location: this.skipped, code: "UNRECOGNIZED_BYTES",
        detail: "已跳过不属于凭证帧的区间" });
      this.skipped = undefined;
    }
  }

  private notice(events: WireEvent[], count: number, error: FormatError, header?: Header): void {
    const location = this.window.discard(count);
    events.push({ kind: "notice", location, code: error.code, detail: error.message,
      ...(header ? { machine: header.machine, sequence: header.sequence } : {}) });
  }

  private consume(events: WireEvent[], eof: boolean): void {
    while (this.window.size) {
      const bytes = this.window.view();
      let at = 0;
      while (at <= bytes.length - MARKER.length && !startsWithMarker(bytes, at)) {
        at++;
      }
      if (at > bytes.length - MARKER.length) {
        const keep = markerPrefixAtEnd(bytes);
        this.skip(bytes.length - keep);
        if (eof && keep) {
          this.emitSkipped(events);
          this.notice(events, keep, new FormatError("PARTIAL_MARKER", "尾部存在不完整的凭证标记"));
        }
        return;
      }
      this.skip(at);
      this.emitSkipped(events);
      if (this.window.size < HEADER_BYTES) {
        if (eof) {
          this.notice(events, this.window.size, new FormatError("HEADER_SHORT", "尾部凭证帧头不完整"));
        }
        return;
      }
      let header: Header;
      try {
        header = readHeader(this.window.view());
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        this.notice(events, 1, error);
        continue;
      }
      const length = frameBytes(header);
      if (this.window.size < length) {
        if (eof) {
          this.notice(events, this.window.size, new FormatError("BODY_SHORT", "尾部凭证正文不完整"), header);
        }
        return;
      }
      try {
        const value = decodeFrame(this.window.view().subarray(0, length), header);
        const location = this.window.discard(length);
        events.push({ kind: "frame", value, location });
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        this.notice(events, length, error, header);
      }
    }
  }
}
