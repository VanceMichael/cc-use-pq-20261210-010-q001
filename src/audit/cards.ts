import { FormatError } from "../wire/bytes.js";
import { decodeFrame } from "../wire/frame.js";
import { issue } from "../records/codec.js";
import type { Record, Shift } from "../records/model.js";
import { encodeVolume, volumeDigest, VOLUME_OVERHEAD_BYTES, ZERO_PREVIOUS } from "../wire/volume.js";
import { ContinuityProof, frameDigest } from "./proof.js";
import { ShiftIssuer } from "./issuer.js";

export interface CardPolicy {
  cardCapacity: number;
}

// 封册凭证帧的保守长度：24 字节帧头 + 4 字节计数 + 32 字节证明 + 4 字节校验。
const SEAL_FRAME_BYTES = 64;

/**
 * 把一册作业按存储卡容量分卷签发。卷内凭证帧与不分卷文件完全相同，
 * 设备号、序号和封册证明链跨卷连续；每卷写满即封卷，可随时取下独立送达。
 */
export class CardIssuer {
  private readonly issuer: ShiftIssuer;
  private readonly proof = new ContinuityProof();
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private totalFrames = 0;
  private index = 0;
  private previous = Uint8Array.from(ZERO_PREVIOUS);
  private bookKey: Uint8Array | undefined;
  private readonly completed: Uint8Array[] = [];
  private finished = false;

  constructor(readonly machine: number, readonly work: Shift, private readonly policy: CardPolicy) {
    this.issuer = new ShiftIssuer(machine, work);
  }

  get volumes(): readonly Uint8Array[] {
    return this.completed;
  }

  get sealed(): boolean {
    return this.finished;
  }

  start(revision: 1 | 2): void {
    const draft = issue(this.work, this.machine, 1, revision);
    this.checkFits(draft.length);
    this.addFrame(this.issuer.start(revision), false);
  }

  write(value: Exclude<Record, { kind: "shift" | "seal" }>, revision: 1 | 2): void {
    const draft = issue(value, this.machine, this.proof.count + 1, revision);
    this.checkFits(draft.length);
    this.addFrame(this.issuer.write(value, revision), false);
  }

  seal(revision: 1 | 2): void {
    this.checkFits(SEAL_FRAME_BYTES);
    this.addFrame(this.issuer.seal(revision), true);
    this.closeVolume(true);
    this.finished = true;
  }

  private checkFits(frameBytes: number): void {
    if (VOLUME_OVERHEAD_BYTES + frameBytes > this.policy.cardCapacity) {
      throw new FormatError("CARD_CAPACITY", "存储卡容量不足以保存一条完整凭证，未提交不完整的卷");
    }
  }

  private addFrame(bytes: Uint8Array, seal: boolean): void {
    if (this.bufferedBytes + bytes.length + VOLUME_OVERHEAD_BYTES > this.policy.cardCapacity) {
      this.closeVolume(false);
    }
    const frame = decodeFrame(bytes);
    if (this.bookKey === undefined) {
      this.bookKey = frameDigest(frame.header, frame.plain);
    }
    this.buffered.push(bytes);
    this.bufferedBytes += bytes.length;
    if (!seal) {
      this.proof.append(frame);
    }
    this.totalFrames++;
  }

  private closeVolume(final: boolean): void {
    const volume = encodeVolume(
      { final, index: this.index, machine: this.machine, bookKey: this.bookKey!, previous: this.previous },
      this.buffered,
      { frames: this.buffered.length, totalFrames: this.totalFrames, proof: this.proof.snapshot() });
    this.completed.push(volume);
    this.previous = volumeDigest(volume);
    this.index++;
    this.buffered = [];
    this.bufferedBytes = 0;
  }
}
