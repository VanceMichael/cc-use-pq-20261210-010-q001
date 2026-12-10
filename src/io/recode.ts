import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdtemp, unlink, rmdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { finished } from "node:stream/promises";
import { FormatError } from "../wire/bytes.js";
import { ArchiveReader } from "../audit/archive.js";
import { ShiftIssuer } from "../audit/issuer.js";
import { decodeRecord } from "../records/codec.js";
import { StreamDecoder, type WireEvent } from "../wire/stream.js";
import { byteChunks } from "./receive.js";

export interface RecodeResult {
  sourceBooks: number;
  writtenFrames: number;
  bytesWritten: number;
}

class Converter {
  private readonly audit = new ArchiveReader();
  private readonly decoded = new StreamDecoder();
  private readonly issuers = new Map<number, ShiftIssuer>();
  readonly result: RecodeResult = { sourceBooks: 0, writtenFrames: 0, bytesWritten: 0 };

  constructor(private readonly revision: 1 | 2) {}

  *push(bytes: Uint8Array): Generator<Uint8Array> {
    for (const event of this.audit.push(bytes)) {
      if (event.kind === "notice") {
        throw new FormatError("RECODE_SOURCE", "来件未通过核对：" + event.code);
      }
      this.result.sourceBooks++;
    }
    for (const event of this.decoded.push(bytes)) {
      yield this.frame(event);
    }
  }

  finish(): void {
    const remainder = this.audit.finish();
    const bad = remainder.find(event => event.kind === "notice");
    if (bad?.kind === "notice") {
      throw new FormatError("RECODE_SOURCE", "来件未通过核对：" + bad.code);
    }
    if (this.decoded.finish().length || this.issuers.size) {
      throw new FormatError("RECODE_INCOMPLETE", "仍有未完成转写的作业册");
    }
    if (!this.result.sourceBooks) {
      throw new FormatError("RECODE_EMPTY", "未找到可转写的已封作业册");
    }
  }

  private frame(event: WireEvent): Uint8Array {
    if (event.kind !== "frame") {
      throw new FormatError("RECODE_SOURCE", "来件未通过读帧：" + event.code);
    }
    const { machine } = event.value.header;
    const record = decodeRecord(event.value);
    let converted: Uint8Array;
    if (record.kind === "shift") {
      if (this.issuers.has(machine)) {
        throw new FormatError("RECODE_INCOMPLETE", "设备上一本凭证还未封册");
      }
      const issuer = new ShiftIssuer(machine, record);
      this.issuers.set(machine, issuer);
      converted = issuer.start(this.revision);
    } else {
      const issuer = this.issuers.get(machine);
      if (!issuer) {
        throw new FormatError("RECODE_SOURCE", "缺少设备的起始凭证");
      }
      if (record.kind === "seal") {
        converted = issuer.seal(this.revision);
        this.issuers.delete(machine);
      } else {
        converted = issuer.write(record, this.revision);
      }
    }
    this.result.writtenFrames++;
    this.result.bytesWritten += converted.length;
    return converted;
  }
}

export async function recode(input: string, destination: string, revision: 1 | 2): Promise<RecodeResult> {
  const work = await mkdtemp(join(dirname(destination), ".qzj-"));
  const temp = join(work, "output");
  const stream = createWriteStream(temp, { flags: "wx", mode: 0o600 });
  const completion = finished(stream);
  // Consumption may be waiting on source I/O when the sink fails.
  // Attach the handler now, then rethrow when the operation joins the sink.
  void completion.catch(() => undefined);
  const decoder = new Converter(revision);
  try {
    await once(stream, "open");
    for await (const bytes of byteChunks(createReadStream(input, { highWaterMark: 16384 }))) {
      for (const frame of decoder.push(bytes)) {
        if (!stream.write(frame)) {
          await Promise.race([once(stream, "drain"), completion]);
        }
      }
    }
    decoder.finish();
    stream.end();
    await completion;
    await link(temp, destination);
    return decoder.result;
  } finally {
    stream.destroy();
    await completion.catch(() => undefined);
    try {
      await unlink(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    } finally {
      await rmdir(work);
    }
  }
}
