import { test } from "node:test";
import assert from "node:assert/strict";
import { ArchiveReader, MAX_OPEN_SHIFTS } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { ContinuityProof } from "../dist/audit/proof.js";
import { decodeFrame } from "../dist/wire/frame.js";
import { issue, decodeRecord } from "../dist/records/codec.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { ReportTotals } from "../dist/report/summary.js";
import { compareArchives } from "../dist/report/reconcile.js";
import { originRows } from "../dist/report/memo.js";
import { auditDemo } from "../dist/demo/scenario.js";

const shift = { kind: "shift", station: "EAST", day: 20261210, tariff: 875, operator: "岑师傅" };
const job = { kind: "job", ticket: "T-2", plot: "P-1", areaMilli: 2000, operation: "till", feeCents: 1750, minutes: 42 };
const correction = { ...job, kind: "correction", previousSequence: 2, areaMilli: 1200, feeCents: 1050, reason: "复查田界" };
const voidOrder = { kind: "void", ticket: "T-2", previousSequence: 2, reason: "回单重核撤销" };
const isCode = (code) => (e) => e?.code === code;

function audit(parts, width = 7) {
  const input = concatenate(parts);
  const reader = new ArchiveReader();
  const events = [];
  for (let offset = 0; offset < input.length; offset += width) {
    events.push(...reader.push(input.subarray(offset, offset + width)));
  }
  events.push(...reader.finish());
  return events;
}

function book(machine, records, revision = 2, context = shift) {
  const issuer = new ShiftIssuer(machine, context);
  return [issuer.start(revision), ...records.map(value => issuer.write(value, revision)), issuer.seal(revision)];
}

test("每册先开、再提交有效凭证，尾部证明计入可选凭证", () => {
  const parts = book(1, [job, correction, { kind: "unlisted", code: 128, content: Uint8Array.of(2, 8) }]);
  const result = audit(parts);
  assert.equal(result.length, 1);
  const closed = result[0];
  assert.equal(closed.kind, "closed");
  assert.equal(closed.machine, 1);
  assert.equal(closed.entries, 4);
  assert.equal(closed.optionalCount, 1);
  assert.equal(closed.bill.totalCents, 1050);
  assert.equal(closed.bill.activeTickets, 1);
  assert.equal(closed.bill.voidedTickets, 0);
  assert.equal(closed.bill.plots[0].areaMilli, 1200);
  assert.deepEqual(closed.bill.tickets[0].opened.span, { start: parts[0].length, end: parts[0].length + parts[1].length });
  assert.equal(closed.bill.tickets[0].effective.sequence, 3);
});

test("更正必须引用现行版本，改地块和金额的凭证被拒绝", () => {
  const issuer = new ShiftIssuer(1, shift);
  const head = issuer.start(2);
  const original = issuer.write(job, 2);
  assert.throws(() => issuer.write({ ...correction, previousSequence: 1 }, 2), isCode("CORRECTION_REF"));
  assert.throws(() => issuer.write({ ...correction, plot: "P-2" }, 2), isCode("CORRECTION_SCOPE"));
  assert.throws(() => issuer.write({ ...correction, operation: "sow" }, 2), isCode("CORRECTION_SCOPE"));
  assert.throws(() => issuer.write({ ...correction, feeCents: 99 }, 2), isCode("TARIFF"));
  assert.throws(() => issuer.write(job, 2), isCode("TICKET_EXISTS"));
  const valid = issuer.write(correction, 2);
  const tail = issuer.seal(2);
  const [record] = audit([head, original, valid, tail]);
  assert.equal(decodeFrame(valid).header.sequence, 3);
  assert.equal(record.bill.totalCents, 1050);
  assert.throws(() => issuer.write(job, 2), isCode("ISSUER_CLOSED"));
  assert.throws(() => issuer.seal(2), isCode("ISSUER_CLOSED"));
});

test("一道撤销按当前凭证归属并停止退回已作废记录", () => {
  const issuer = new ShiftIssuer(1, shift);
  const begin = issuer.start(1);
  assert.throws(() => issuer.start(2), isCode("ISSUER_OPEN"));
  assert.throws(() => issuer.write(voidOrder, 1), isCode("VOID_REF"));
  const initial = issuer.write(job, 1);
  const change = issuer.write(correction, 2);
  assert.throws(() => issuer.write(voidOrder, 2), isCode("VOID_REF"));
  const removed = issuer.write({ ...voidOrder, previousSequence: 3 }, 2);
  assert.throws(() => issuer.write(correction, 2), isCode("CORRECTION_REF"));
  const sealed = issuer.seal(2);
  const [result] = audit([begin, initial, change, removed, sealed]);
  assert.equal(result.bill.totalCents, 0);
  assert.equal(result.bill.activeTickets, 0);
  assert.equal(result.bill.voidedTickets, 1);
  assert.equal(result.bill.tickets[0].voided.sequence, 4);
  assert.equal(result.bill.tickets[0].voided.span.end, result.seal.start);
  assert.deepEqual(result.bill.plots, []);
});

test("旧新版面积保留一致的换算，回写旧版时报告精度损失", () => {
  const amount = { ...job, areaMilli: 1010, feeCents: applicableFee(shift, { ...job, areaMilli: 1010 }) };
  const legacy = decodeRecord(decodeFrame(issue(amount, 1, 2, 1)));
  const modern = decodeRecord(decodeFrame(issue(amount, 1, 2, 2)));
  assert.deepEqual(legacy, modern);
  assert.equal(modern.areaMilli, 1010);
  assert.equal(amount.feeCents, 884);
  assert.throws(() => issue({ ...amount, areaMilli: 1009 }, 1, 2, 1), isCode("DOWNGRADE"));
  assert.throws(() => issue({ ...amount, note: "田界确认" }, 1, 2, 1), isCode("DOWNGRADE"));
  const withNote = decodeRecord(decodeFrame(issue({ ...amount, note: "田界确认" }, 1, 2, 2)));
  assert.equal(withNote.note, "田界确认");
});

test("非有效作业日和工种不会落入序号链", () => {
  assert.throws(() => book(1, [], 1, { ...shift, day: 20260229 }), isCode("DATE"));
  assert.throws(() => book(1, [], 2, { ...shift, day: 20260431 }), isCode("DATE"));
  assert.throws(() => book(1, [{ ...job, operation: "other" }]), isCode("OPERATION"));
  assert.throws(() => book(1, [{ ...job, ticket: "t-2" }]), isCode("IDENTITY"));
  assert.throws(() => book(1, [{ ...job, areaMilli: 0 }]), isCode("RANGE"));
  const good = book(1, [], 2, { ...shift, day: 20280229 });
  assert.equal(audit(good)[0].bill.day, 20280229);
});

test("两台设备交错上传，损伤局限在对应作业册", () => {
  const [one, record, seal] = book(1, [job]);
  const [second, secondRecord, secondSeal] = book(2, [job], 2, { ...shift, station: "NORTH" });
  const damaged = record.slice();
  damaged[26] ^= 2;
  const result = audit([one, second, damaged, secondRecord, seal, secondSeal]);
  assert.deepEqual(result.map(r => [r.machine, r.code ?? r.kind]),
    [[1, "BODY_CHECKSUM"], [1, "SEAL_MISMATCH"], [2, "closed"]]);
  assert.equal(result[2].bill.station, "NORTH");
  assert.equal(result[2].bill.totalCents, 1750);
  const earlier = audit([one, second, record, secondRecord, seal, secondSeal]);
  assert.equal(earlier.filter(x => x.kind === "closed").length, 2);
});

test("跳号、有效校验但错误封册、末尾未封全有单独结果", () => {
  const [head, work, tail] = book(1, [job]);
  const jump = issue(job, 1, 3, 2);
  assert.deepEqual(audit([head, jump, tail]).map(r => r.code), ["SEQUENCE", "SEAL_MISMATCH"]);
  const wrongSeal = issue({ kind: "seal", count: 2, proof: new Uint8Array(32) }, 1, 3, 2);
  assert.deepEqual(audit([head, work, wrongSeal]).map(r => r.code), ["SEAL_MISMATCH"]);
  assert.deepEqual(audit([head, work]).map(r => r.code), ["UNSEALED"]);
  assert.deepEqual(audit([work, tail]).map(r => r.code), ["NO_SHIFT", "NO_SHIFT"]);
});

test("封册证明返回的字节副本不会反向影响顺序校验", () => {
  const verifier = new ContinuityProof();
  const [head, work] = book(1, [job]);
  verifier.append(decodeFrame(head));
  const checkpoint = verifier.snapshot();
  checkpoint[0] ^= 1;
  assert.equal(verifier.matches(1, checkpoint), false);
  assert.equal(verifier.matches(1, verifier.snapshot()), true);
  verifier.append(decodeFrame(work));
  assert.equal(verifier.matches(1, verifier.snapshot()), false);
  assert.equal(verifier.matches(2, verifier.snapshot()), true);
  assert.equal(verifier.matches(2, new Uint8Array(31)), false);
});

test("未封册设备数达到上限仍能正常处理已接受的设备", () => {
  const writers = Array.from({ length: MAX_OPEN_SHIFTS + 1 }, (_, i) => new ShiftIssuer(i + 1, shift));
  const spent = writers.map(w => w.start(2));
  spent.push(writers[0].seal(2));
  spent.push(writers[MAX_OPEN_SHIFTS].seal(2));
  const result = audit(spent, 4096);
  assert.equal(result[0].code, "SHIFT_LIMIT");
  assert.equal(result[1].kind, "closed");
  assert.equal(result[2].code, "NO_SHIFT");
  assert.equal(result.filter(x => x.code === "UNSEALED").length, MAX_OPEN_SHIFTS - 1);
});

test("重复导入同一封册不会再次累计费用", () => {
  const packet = book(10, [job], 2);
  const result = audit([...packet, ...packet]);
  const totals = new ReportTotals();
  assert.equal(result.length, 2);
  assert.equal(totals.accept(result[0]), true);
  assert.equal(totals.accept(result[1]), false);
  const report = totals.snapshot();
  assert.equal(report.stations[0].cents, 1750);
  assert.equal(report.stations[0].shifts, 1);
  assert.equal(report.closedShifts, 1);
  assert.deepEqual(report.diagnostics, [{ code: "DUPLICATE_SHIFT", count: 1 }]);
});

test("对读取证保留原片段，对账不把更正当另一份作业", () => {
  const originally = audit(book(2, [job], 1));
  const amended = audit(book(2, [job, correction], 2));
  const [comparison] = compareArchives(originally, amended);
  assert.equal(comparison.decision, "different-bill");
  assert.deepEqual(comparison.differences[0].changed, ["areaMilli", "feeCents"]);
  assert.equal(comparison.differences[0].left.sequence, 2);
  assert.equal(comparison.differences[0].right.sequence, 3);
  const proof = originRows({ station: "EAST", plot: "P-1" }, amended[0]);
  assert.equal(proof.length, 1);
  assert.equal(proof[0].cents, 1050);
  assert.ok(proof[0].effect.start >= proof[0].opening.end);
  assert.ok(proof[0].seal.start >= proof[0].effect.end);
  assert.deepEqual(originRows({ station: "WEST", plot: "P-1" }, amended[0]), []);
});

test("交错样例在不同分块方式下账和证据一致", () => {
  const one = auditDemo(1);
  const another = auditDemo(8000);
  assert.deepEqual(one, another);
  assert.equal(one.totals.closedShifts, 2);
  assert.equal(one.totals.stations.find(r => r.station === "EAST").cents, 1020);
  assert.equal(one.totals.stations.find(r => r.station === "WEST").cents, 0);
  assert.equal(one.totals.warnings, 0);
});
