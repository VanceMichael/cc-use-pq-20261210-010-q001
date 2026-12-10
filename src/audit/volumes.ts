import { FormatError } from "../wire/bytes.js";
import { codes, type Frame } from "../wire/frame.js";
import type { Span } from "../wire/stream.js";
import { decodeRecord } from "../records/codec.js";
import { WorkRegister } from "../register/ledger.js";
import { ContinuityProof, frameDigest, MAX_ENTRIES_PER_SHIFT } from "./proof.js";
import type { ClosedShift, Notice } from "./archive.js";
import { decodeVolume, volumeDigest } from "../wire/volume.js";

export const DEFAULT_MAX_PENDING_VOLUMES = 64;

export interface VolumeAuditPolicy {
  cardCapacity?: number;
  maxPendingVolumes?: number;
}

export interface VolumeEvidence {
  index: number;
  digest: string;
  frames: number;
}
export interface VolumeClosedShift extends ClosedShift {
  volumes: VolumeEvidence[];
}
export interface VolumeRegistered {
  kind: "volume";
  machine: number;
  bookKey: string;
  index: number;
  digest: string;
  final: boolean;
  frames: number;
  state: "linked" | "pending";
}
export interface VolumeConflict {
  kind: "conflict";
  machine: number;
  bookKey: string;
  index: number;
  kept: string;
  rival: string;
  detail: string;
}
export interface VolumeDispute {
  kind: "dispute";
  machine: number;
  bookKey: string;
  index: number;
  delivered: string;
  rival: string;
  detail: string;
}
export interface VolumeNotice extends Notice {
  bookKey?: string;
  index?: number;
  digest?: string;
}
export type VolumeEvent = VolumeClosedShift | VolumeRegistered | VolumeConflict | VolumeDispute | VolumeNotice;

export type SettlementStatus = "collecting" | "conflict" | "payable" | "disputed" | "rejected";
export interface SettlementRow {
  machine: number;
  bookKey: string;
  station?: string;
  day?: number;
  status: SettlementStatus;
  volumes: number[];
  pending: number;
  rivals: number[];
  deliveredCents: number | null;
  payableCents: number;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

interface StoredVolume {
  index: number;
  digest: string;
  previous: string;
  bytes: Uint8Array;
  final: boolean;
  frames: { frame: Frame; span: Span }[];
  totalFrames: number;
  proof: Uint8Array;
  entryCount: number;
  lastSequence: number;
}

interface BookState {
  bookKey: string;
  machine: number;
  volumes: Map<number, StoredVolume>;
  rivals: Map<number, StoredVolume[]>;
  pending: StoredVolume[];
  register?: WorkRegister;
  station?: string;
  day?: number;
  shiftSpan?: Span;
  optionalCount: number;
  entries: number;
  broken: boolean;
  failed: boolean;
  conflict: boolean;
  closed?: VolumeClosedShift;
  finalIndex?: number;
}

interface FaultContext {
  machine?: number;
  sequence?: number;
  bookKey?: string;
  index?: number;
  digest?: string;
}

/**
 * 按卷独立核对分卷作业册。续卷通过前卷摘要链接成册，缺少前驱的续卷登记为
 * 待核且不入账；相同内容的卷只入账一次；各自有效却从同一卷分叉的续卷形成
 * 待查冲突；已交付结果之后到达的续卷把该册结算资格标记为争议。
 */
export class VolumeAuditor {
  private readonly books = new Map<string, BookState>();
  private readonly cardCapacity?: number;
  private readonly maxPending: number;
  private pendingTotal = 0;

  constructor(policy: VolumeAuditPolicy = {}) {
    const { cardCapacity, maxPendingVolumes } = policy;
    if (cardCapacity !== undefined && (!Number.isInteger(cardCapacity) || cardCapacity < 1)) {
      throw new FormatError("CARD_CAPACITY", "存储卡容量须为正整数");
    }
    if (maxPendingVolumes !== undefined && (!Number.isInteger(maxPendingVolumes) || maxPendingVolumes < 0)) {
      throw new FormatError("PENDING_LIMIT", "待核卷上限须为非负整数");
    }
    this.cardCapacity = cardCapacity;
    this.maxPending = maxPendingVolumes ?? DEFAULT_MAX_PENDING_VOLUMES;
  }

  accept(bytes: Uint8Array): VolumeEvent[] {
    let parsed;
    try {
      parsed = decodeVolume(bytes);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      return [this.fault(error.code, error.message, { start: 0, end: bytes.length }, {})];
    }
    const digest = hex(volumeDigest(bytes));
    const { header } = parsed;
    const bookKey = hex(header.bookKey);
    const card = { index: header.index, digest };
    const whole = { start: 0, end: bytes.length, card };
    const context = { machine: header.machine, bookKey, index: header.index, digest };
    if (this.cardCapacity !== undefined && bytes.length > this.cardCapacity) {
      return [this.fault("CARD_CAPACITY", "单卷超过配置的存储卡容量", whole, context)];
    }
    let book = this.books.get(bookKey);
    if (book && header.machine !== book.machine) {
      return [this.fault("VOLUME_MACHINE", "卷设备号与册内其他卷不一致", whole, context)];
    }
    if (book && this.findDigest(book, digest)) {
      return [this.fault("DUPLICATE_VOLUME", "相同内容的卷已登记，不重复入账", whole, context)];
    }
    if (book?.closed && header.index > book.finalIndex!) {
      return [this.fault("BOOK_SEALED", "作业册已封册，不再接受更晚的续卷", whole, context)];
    }
    book ??= this.createBook(bookKey, header.machine);
    const stored: StoredVolume = {
      index: header.index, digest, previous: hex(header.previous), bytes, final: header.final,
      frames: parsed.frames.map(({ frame, span }) => ({ frame, span: { ...span, card } })),
      totalFrames: parsed.trailer.totalFrames, proof: parsed.trailer.proof,
      entryCount: 0, lastSequence: 0,
    };
    const predecessor = header.index > 0 ? book.volumes.get(header.index - 1) : undefined;
    if (header.index === 0 || (predecessor && stored.previous === predecessor.digest)) {
      let result;
      try {
        result = this.verify(book, stored, predecessor);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        return [this.fault(error.code, error.message, whole, context)];
      }
      stored.entryCount = result.entryCount;
      stored.lastSequence = result.lastSequence;
      stored.proof = result.proof;
      const kept = book.volumes.get(stored.index);
      if (kept) {
        return this.rival(book, stored, kept);
      }
      const events: VolumeEvent[] = [this.registered(book, stored, "linked")];
      book.volumes.set(stored.index, stored);
      events.push(...this.feed(book, stored));
      if (stored.final && !book.closed) {
        events.push(...this.close(book, stored));
      }
      events.push(...this.cascade(book));
      return events;
    }
    if (this.pendingTotal >= this.maxPending) {
      return [this.fault("PENDING_LIMIT", "缺少前驱的待核续卷数量超过配置上限", whole, context)];
    }
    book.pending.push(stored);
    this.pendingTotal++;
    return [this.registered(book, stored, "pending")];
  }

  settlements(): SettlementRow[] {
    return [...this.books.values()].map(book => {
      const status: SettlementStatus = book.closed
        ? (book.conflict ? "disputed" : "payable")
        : book.failed ? "rejected" : book.conflict ? "conflict" : "collecting";
      return {
        machine: book.machine,
        bookKey: book.bookKey,
        ...(book.station !== undefined ? { station: book.station, day: book.day! } : {}),
        status,
        volumes: [...book.volumes.keys()].sort((a, b) => a - b),
        pending: book.pending.length,
        rivals: [...book.rivals.keys()].sort((a, b) => a - b),
        deliveredCents: book.closed ? book.closed.bill.totalCents : null,
        payableCents: book.closed && !book.conflict ? book.closed.bill.totalCents : 0,
      };
    }).sort((a, b) => a.machine - b.machine || a.bookKey.localeCompare(b.bookKey, "en"));
  }

  private createBook(bookKey: string, machine: number): BookState {
    const book: BookState = { bookKey, machine, volumes: new Map(), rivals: new Map(), pending: [],
      optionalCount: 0, entries: 0, broken: false, failed: false, conflict: false };
    this.books.set(bookKey, book);
    return book;
  }

  private fault(code: string, detail: string, span: Span, context: FaultContext): VolumeNotice {
    return { kind: "notice", code, detail, span,
      ...(context.machine !== undefined ? { machine: context.machine } : {}),
      ...(context.sequence !== undefined ? { sequence: context.sequence } : {}),
      ...(context.bookKey !== undefined ? { bookKey: context.bookKey } : {}),
      ...(context.index !== undefined ? { index: context.index } : {}),
      ...(context.digest !== undefined ? { digest: context.digest } : {}) };
  }

  private registered(book: BookState, stored: StoredVolume, state: "linked" | "pending"): VolumeRegistered {
    return { kind: "volume", machine: book.machine, bookKey: book.bookKey, index: stored.index,
      digest: stored.digest, final: stored.final, frames: stored.frames.length, state };
  }

  private findDigest(book: BookState, digest: string): boolean {
    if ([...book.volumes.values()].some(volume => volume.digest === digest)) {
      return true;
    }
    if (book.pending.some(volume => volume.digest === digest)) {
      return true;
    }
    return [...book.rivals.values()].some(list => list.some(volume => volume.digest === digest));
  }

  private verify(book: BookState, stored: StoredVolume, previous?: StoredVolume):
      { proof: Uint8Array; entryCount: number; lastSequence: number } {
    const chain = previous ? ContinuityProof.resume(previous.proof, previous.entryCount) : new ContinuityProof();
    let expected = previous ? previous.lastSequence + 1 : 1;
    for (const { frame } of stored.frames) {
      if (frame.header.sequence !== expected) {
        throw new FormatError("SEQUENCE", "卷内凭证序号不与册内前序连续");
      }
      expected++;
      if (frame.header.kind !== codes.seal) {
        chain.append(frame);
      }
    }
    if (!previous) {
      const first = stored.frames[0]!.frame;
      if (first.header.kind !== codes.shift) {
        throw new FormatError("VOLUME_OPEN", "首卷须以开册凭证开始");
      }
      if (first.header.machine !== book.machine) {
        throw new FormatError("VOLUME_MACHINE", "卷设备号与开册凭证不一致");
      }
      if (hex(frameDigest(first.header, first.plain)) !== book.bookKey) {
        throw new FormatError("VOLUME_KEY", "卷册标识与开册凭证不符");
      }
    }
    if (hex(stored.proof) !== hex(chain.snapshot())) {
      throw new FormatError("CHAIN_PROOF", "续卷衔接证明与卷内凭证不符");
    }
    if (stored.totalFrames !== (previous?.totalFrames ?? 0) + stored.frames.length) {
      throw new FormatError("CHAIN_COUNT", "续卷登记的累计凭证数不符");
    }
    return { proof: chain.snapshot(), entryCount: chain.count, lastSequence: expected - 1 };
  }

  private feed(book: BookState, stored: StoredVolume): VolumeEvent[] {
    const events: VolumeEvent[] = [];
    const context = { machine: book.machine, bookKey: book.bookKey, index: stored.index, digest: stored.digest };
    for (const { frame, span } of stored.frames) {
      const at = { ...context, sequence: frame.header.sequence };
      let data;
      try {
        data = decodeRecord(frame);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        book.broken = true;
        events.push(this.fault(error.code, error.message, span, at));
        continue;
      }
      if (data.kind === "shift") {
        if (frame.header.sequence !== 1 || book.register) {
          book.broken = true;
          events.push(this.fault("SHIFT_SEQUENCE", "作业册须从第一张凭证开始", span, at));
          continue;
        }
        book.register = new WorkRegister(data);
        book.station = data.station;
        book.day = data.day;
        book.shiftSpan = span;
        continue;
      }
      if (data.kind === "seal") {
        continue;
      }
      if (book.broken) {
        events.push(this.fault("ISOLATED", "所在作业册因前序来件不连续被隔离", span, at));
        continue;
      }
      if (!book.register || book.entries >= MAX_ENTRIES_PER_SHIFT) {
        book.broken = true;
        events.push(this.fault("SEQUENCE", "凭证序号不连续或单册条数超限", span, at));
        continue;
      }
      try {
        const receipt = { sequence: frame.header.sequence, revision: frame.header.revision, span };
        if (data.kind === "job" || data.kind === "correction") {
          book.register.set(data, receipt);
        } else if (data.kind === "void") {
          book.register.cancel(data, receipt);
        } else {
          book.optionalCount++;
        }
        book.entries++;
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        book.broken = true;
        events.push(this.fault(error.code, error.message, span, at));
      }
    }
    return events;
  }

  private close(book: BookState, stored: StoredVolume): VolumeEvent[] {
    const sealFrame = stored.frames[stored.frames.length - 1]!;
    const context = { machine: book.machine, bookKey: book.bookKey, index: stored.index,
      digest: stored.digest, sequence: sealFrame.frame.header.sequence };
    let data;
    try {
      data = decodeRecord(sealFrame.frame);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      book.failed = true;
      return [this.fault(error.code, error.message, sealFrame.span, context)];
    }
    const sound = data.kind === "seal" && !book.broken && book.register !== undefined &&
      ContinuityProof.resume(stored.proof, stored.entryCount).matches(data.count, data.proof);
    if (!sound || data.kind !== "seal") {
      book.failed = true;
      return [this.fault("SEAL_MISMATCH", "作业册不连续或封册证明不匹配，不计入账单", sealFrame.span, context)];
    }
    if (book.conflict) {
      // 存在待查冲突：不能任意择取一条分叉交付账单。
      return [];
    }
    const event: VolumeClosedShift = {
      kind: "closed",
      machine: book.machine,
      start: book.shiftSpan!,
      seal: sealFrame.span,
      proof: hex(data.proof),
      entries: data.count,
      optionalCount: book.optionalCount,
      bill: book.register!.summary(),
      volumes: [...book.volumes.values()].map(volume =>
        ({ index: volume.index, digest: volume.digest, frames: volume.frames.length })),
    };
    book.closed = event;
    book.finalIndex = stored.index;
    return [event];
  }

  private rival(book: BookState, stored: StoredVolume, kept: StoredVolume): VolumeEvent[] {
    const list = book.rivals.get(stored.index) ?? [];
    list.push(stored);
    book.rivals.set(stored.index, list);
    book.conflict = true;
    if (book.closed) {
      return [{ kind: "dispute", machine: book.machine, bookKey: book.bookKey, index: stored.index,
        delivered: kept.digest, rival: stored.digest,
        detail: "已交付核对结果之后收到另一份有效续卷，保留原结果及证据，该册结算资格存在争议" }];
    }
    return [{ kind: "conflict", machine: book.machine, bookKey: book.bookKey, index: stored.index,
      kept: kept.digest, rival: stored.digest,
      detail: "两份各自有效的续卷声明同一前卷，核查前不作择取" }];
  }

  private cascade(book: BookState): VolumeEvent[] {
    const events: VolumeEvent[] = [];
    for (;;) {
      const next = book.volumes.size;
      const tip = book.volumes.get(next - 1);
      if (!tip) {
        return events;
      }
      const at = book.pending.findIndex(candidate => candidate.index === next && candidate.previous === tip.digest);
      if (at < 0) {
        return events;
      }
      const candidate = book.pending.splice(at, 1)[0]!;
      this.pendingTotal--;
      let result;
      try {
        result = this.verify(book, candidate, tip);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        events.push(this.fault(error.code, error.message,
          { start: 0, end: candidate.bytes.length, card: { index: candidate.index, digest: candidate.digest } },
          { machine: book.machine, bookKey: book.bookKey, index: candidate.index, digest: candidate.digest }));
        continue;
      }
      candidate.entryCount = result.entryCount;
      candidate.lastSequence = result.lastSequence;
      candidate.proof = result.proof;
      events.push(this.registered(book, candidate, "linked"));
      book.volumes.set(candidate.index, candidate);
      events.push(...this.feed(book, candidate));
      if (candidate.final && !book.closed) {
        events.push(...this.close(book, candidate));
      }
    }
  }
}
