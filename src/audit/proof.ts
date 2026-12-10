import { createHash, timingSafeEqual } from "node:crypto";
import { Writer } from "../wire/bytes.js";
import type { Frame, Header } from "../wire/frame.js";

const seed = new Uint8Array(32);
export const MAX_ENTRIES_PER_SHIFT = 5000;

export function frameDigest(header: Header, plain: Uint8Array): Uint8Array {
  const identity = new Writer(14);
  identity.u8(header.revision);
  identity.u8(header.kind);
  identity.u32(header.machine);
  identity.u32(header.sequence);
  identity.u32(plain.length);
  return createHash("sha256").update(identity.finish()).update(plain).digest();
}

export class ContinuityProof {
  private value = seed;
  count = 0;

  append(frame: Frame): void {
    this.value = createHash("sha256").update(this.value)
      .update(frameDigest(frame.header, frame.plain)).digest();
    this.count++;
  }

  matches(count: number, digest: Uint8Array): boolean {
    return this.count === count && digest.length === 32 && timingSafeEqual(this.value, digest);
  }

  snapshot(): Uint8Array {
    return Uint8Array.from(this.value);
  }
}
