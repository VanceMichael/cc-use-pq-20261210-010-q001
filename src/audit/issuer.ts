import { FormatError } from "../wire/bytes.js";
import { decodeFrame } from "../wire/frame.js";
import { issue } from "../records/codec.js";
import type { Record, Shift } from "../records/model.js";
import { ContinuityProof, MAX_ENTRIES_PER_SHIFT } from "./proof.js";
import { WorkRegister } from "../register/ledger.js";

export class ShiftIssuer {
  private readonly proof = new ContinuityProof();
  private readonly register: WorkRegister;
  private sequence = 1;
  private stage: "new" | "open" | "sealed" = "new";

  constructor(readonly machine: number, readonly work: Shift) {
    this.register = new WorkRegister(work);
  }

  start(revision: 1 | 2): Uint8Array {
    if (this.stage !== "new") {
      throw new FormatError("ISSUER_OPEN", "本册已开启");
    }
    const output = this.append(this.work, revision);
    this.stage = "open";
    return output;
  }

  write(value: Exclude<Record, { kind: "shift" | "seal" }>, revision: 1 | 2): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "只允许向未封作业册签发凭证");
    }
    if (this.proof.count >= MAX_ENTRIES_PER_SHIFT) {
      throw new FormatError("ENTRY_LIMIT", "本册凭证数超限");
    }
    const bytes = issue(value, this.machine, this.sequence, revision);
    const receipt = { revision, sequence: this.sequence, span: { start: 0, end: bytes.length } };
    if (value.kind === "job" || value.kind === "correction") {
      this.register.set(value, receipt);
    } else if (value.kind === "void") {
      this.register.cancel(value, receipt);
    }
    this.commit(bytes);
    return bytes;
  }

  seal(revision: 1 | 2): Uint8Array {
    if (this.stage !== "open") {
      throw new FormatError("ISSUER_CLOSED", "没有可封册的作业");
    }
    const value = { kind: "seal", count: this.proof.count, proof: this.proof.snapshot() } as const;
    const output = issue(value, this.machine, this.sequence, revision);
    this.stage = "sealed";
    return output;
  }

  private append(value: Shift, revision: 1 | 2): Uint8Array {
    const bytes = issue(value, this.machine, this.sequence, revision);
    this.commit(bytes);
    return bytes;
  }

  private commit(bytes: Uint8Array): void {
    this.proof.append(decodeFrame(bytes));
    this.sequence++;
  }
}
