import { ShiftIssuer } from "../audit/issuer.js";
import { CardIssuer } from "../audit/cards.js";
import { ArchiveReader, type AuditEvent } from "../audit/archive.js";
import { ReportTotals } from "../report/summary.js";
import { concatenate } from "../wire/bytes.js";
import { applicableFee, type JobDetails, type Operation, type Shift } from "../records/model.js";

export function exampleArchive(): Uint8Array {
  const left = new ShiftIssuer(9, { kind: "shift", station: "EAST", day: 20261210, tariff: 850,
    operator: "孟师傅" });
  const right = new ShiftIssuer(16, { kind: "shift", station: "WEST", day: 20261210, tariff: 1200,
    operator: "邹师傅" });
  const parts = [
    left.start(1),
    right.start(2),
    left.write({ kind: "job", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 2300,
      minutes: 45, feeCents: 1955 }, 1),
    right.write({ kind: "job", ticket: "T-21", plot: "P-17", operation: "haul", areaMilli: 500,
      minutes: 20, feeCents: 600 }, 2),
    left.write({ kind: "correction", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 1200,
      minutes: 42, feeCents: 1020, reason: "按实际界址复核", previousSequence: 2 }, 2),
    right.write({ kind: "void", ticket: "T-21", reason: "凭证回单撤销", previousSequence: 2 }, 2),
    left.write({ kind: "unlisted", code: 141, content: new Uint8Array(60).fill(80) }, 2),
    right.seal(2),
    left.seal(2),
  ];
  return concatenate(parts);
}

export function exampleCards(capacity: number): Uint8Array[] {
  const work: Shift = { kind: "shift", station: "EAST", day: 20261210, tariff: 850, operator: "孟师傅" };
  const fee = (details: JobDetails) => applicableFee(work, details);
  const job = (ticket: string, plot: string, operation: Operation, areaMilli: number, minutes: number) =>
    ({ kind: "job", ticket, plot, operation, areaMilli, minutes,
      feeCents: fee({ plot, operation, areaMilli, minutes, feeCents: 0 }) }) as const;
  const issuer = new CardIssuer(9, work, { cardCapacity: capacity });
  issuer.start(2);
  issuer.write(job("T-21", "P-11", "till", 2300, 45), 2);
  issuer.write(job("T-22", "P-12", "sow", 1500, 60), 2);
  issuer.write(job("T-23", "P-13", "haul", 800, 30), 2);
  issuer.write(job("T-24", "P-14", "harvest", 1000, 50), 2);
  issuer.write(job("T-25", "P-15", "crop-care", 600, 25), 2);
  issuer.write(job("T-26", "P-16", "till", 900, 35), 2);
  issuer.write(job("T-27", "P-17", "sow", 1100, 40), 2);
  issuer.write(job("T-28", "P-18", "haul", 700, 28), 2);
  issuer.write({ kind: "correction", ticket: "T-21", plot: "P-11", operation: "till", areaMilli: 1200,
    minutes: 42, feeCents: fee({ plot: "P-11", operation: "till", areaMilli: 1200, minutes: 42, feeCents: 0 }),
    reason: "按实际界址复核", previousSequence: 2 }, 2);
  issuer.write({ kind: "void", ticket: "T-22", reason: "回单重核撤销", previousSequence: 3 }, 2);
  issuer.seal(2);
  return [...issuer.volumes];
}

export function auditDemo(chunkSize = 7): { events: AuditEvent[]; totals: ReturnType<ReportTotals["snapshot"]> } {  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError("分块长度必须为正整数");
  }
  const input = exampleArchive();
  const reader = new ArchiveReader();
  const totals = new ReportTotals();
  const events: AuditEvent[] = [];
  for (let offset = 0; offset < input.length; offset += chunkSize) {
    events.push(...reader.push(input.subarray(offset, offset + chunkSize)));
  }
  events.push(...reader.finish());
  for (const event of events) {
    totals.accept(event);
  }
  return { events, totals: totals.snapshot() };
}
