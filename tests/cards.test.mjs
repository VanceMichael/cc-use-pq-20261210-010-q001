import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CardIssuer } from "../dist/audit/cards.js";
import { VolumeAuditor } from "../dist/audit/volumes.js";
import { ArchiveReader } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { decodeVolume, volumeDigest } from "../dist/wire/volume.js";
import { decodeFrame } from "../dist/wire/frame.js";
import { decodeRecord } from "../dist/records/codec.js";
import { concatenate } from "../dist/wire/bytes.js";
import { applicableFee } from "../dist/records/model.js";
import { ReportTotals } from "../dist/report/summary.js";
import { compareArchives } from "../dist/report/reconcile.js";
import { originRows } from "../dist/report/memo.js";

const shift = { kind: "shift", station: "EAST", day: 20261210, tariff: 875, operator: "岑师傅" };
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const digestOf = (bytes) => hex(volumeDigest(bytes));
const isCode = (code) => (error) => error?.code === code;

function makeJob(i) {
  const areaMilli = 2000 - i * 100;
  const job = { kind: "job", ticket: `T-${i + 1}`, plot: `P-${i + 1}`, operation: "till",
    areaMilli, minutes: 40 + i, feeCents: 0 };
  return { ...job, feeCents: applicableFee(shift, job) };
}
const correction = { kind: "correction", ticket: "T-1", plot: "P-1", operation: "till", areaMilli: 1200,
  minutes: 38, feeCents: applicableFee(shift, { plot: "P-1", operation: "till", areaMilli: 1200, minutes: 38, feeCents: 0 }),
  reason: "复查田界", previousSequence: 2 };
const voidOrder = { kind: "void", ticket: "T-2", previousSequence: 3, reason: "回单重核撤销" };
const JOB_COUNT = 15;
const expectedCents = [correction.feeCents, ...Array.from({ length: JOB_COUNT - 2 }, (_, i) => makeJob(i + 2).feeCents)]
  .reduce((sum, fee) => sum + fee, 0);

// 同一册作业：前 forkAt 张作业凭证两变体相同，之后分叉出不同的后续作业。
function issueBook(capacity, variant = "A", forkAt = 8) {
  const issuer = new CardIssuer(7, shift, { cardCapacity: capacity });
  issuer.start(2);
  for (let i = 0; i < JOB_COUNT; i++) {
    const job = makeJob(i);
    if (i >= forkAt && variant === "B") {
      const alt = { ...job, plot: `Q-${i + 1}`, areaMilli: job.areaMilli + 50 };
      alt.feeCents = applicableFee(shift, alt);
      issuer.write(alt, 2);
    } else {
      issuer.write(job, 2);
    }
  }
  issuer.write(correction, 2);
  issuer.write(voidOrder, 2);
  issuer.seal(2);
  return issuer.volumes;
}

function legacyClosed() {
  const issuer = new ShiftIssuer(7, shift);
  const parts = [issuer.start(2)];
  for (let i = 0; i < JOB_COUNT; i++) {
    parts.push(issuer.write(makeJob(i), 2));
  }
  parts.push(issuer.write(correction, 2), issuer.write(voidOrder, 2), issuer.seal(2));
  const reader = new ArchiveReader();
  const events = [...reader.push(concatenate(parts)), ...reader.finish()];
  return events.find(event => event.kind === "closed");
}

function forkPoint(a, b) {
  const index = a.findIndex((volume, i) => digestOf(volume) !== digestOf(b[i]));
  assert.ok(index >= 1, "两个变体应共享相同的首卷");
  return index;
}

test("分卷不超过卡容量，过小容量明确报错且不提交不完整的卷", () => {
  for (const capacity of [512, 1024]) {
    const volumes = issueBook(capacity);
    assert.ok(volumes.length >= 2, "容量受限时应分多卷");
    for (const volume of volumes) {
      assert.ok(volume.length <= capacity, `单卷 ${volume.length} 字节不得超过容量 ${capacity}`);
    }
  }
  const tiny = new CardIssuer(7, shift, { cardCapacity: 160 });
  assert.throws(() => tiny.start(2), isCode("CARD_CAPACITY"));
  assert.equal(tiny.volumes.length, 0);
  const limited = new CardIssuer(7, shift, { cardCapacity: 200 });
  limited.start(2);
  const bulky = { kind: "unlisted", code: 200, content: Uint8Array.from({ length: 60 }, (_, i) => (17 * i + 11) % 251) };
  assert.throws(() => limited.write(bulky, 2), isCode("CARD_CAPACITY"));
  assert.equal(limited.volumes.length, 0);
  limited.write(makeJob(0), 2);
  limited.seal(2);
  assert.ok(limited.volumes.length >= 2);
  assert.ok(limited.volumes.every(volume => volume.length <= 200));
  const auditor = new VolumeAuditor({ cardCapacity: 200 });
  const closed = limited.volumes.flatMap(volume => auditor.accept(volume)).find(event => event.kind === "closed");
  assert.equal(closed.bill.totalCents, makeJob(0).feeCents);
});

test("前后卷顺序送达：逐卷链接，账单与不分卷完全一致", () => {
  const volumes = issueBook(512);
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const events = volumes.flatMap(volume => auditor.accept(volume));
  assert.deepEqual(events.filter(event => event.kind === "volume").map(event => event.state),
    volumes.map(() => "linked"));
  const closed = events.filter(event => event.kind === "closed");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].bill.totalCents, expectedCents);
  assert.equal(closed[0].bill.activeTickets, JOB_COUNT - 1);
  assert.equal(closed[0].bill.voidedTickets, 1);
  const legacy = legacyClosed();
  assert.equal(closed[0].proof, legacy.proof, "分卷与不分卷的封册证明应相同");
  assert.equal(closed[0].bill.totalCents, legacy.bill.totalCents);
  assert.equal(compareArchives([legacy], closed)[0].decision, "exact");
  const [row] = auditor.settlements();
  assert.equal(row.status, "payable");
  assert.equal(row.payableCents, expectedCents);
  assert.deepEqual(row.volumes, volumes.map((_, index) => index));
});

test("倒序送达：续卷先登记待核，不提前发账，首卷到达后级联入账", () => {
  const volumes = issueBook(512);
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const delivered = [...volumes].reverse();
  const seen = [];
  for (let i = 0; i < delivered.length; i++) {
    const events = auditor.accept(delivered[i]);
    seen.push(...events);
    if (i < delivered.length - 1) {
      assert.equal(events.filter(event => event.kind === "closed").length, 0, "首卷未到不得提前发账");
      assert.ok(events.every(event => event.kind !== "volume" || event.state === "pending"));
    }
  }
  const closed = seen.filter(event => event.kind === "closed");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].bill.totalCents, expectedCents);
  assert.equal(closed[0].proof, legacyClosed().proof);
  assert.equal(seen.filter(event => event.kind === "volume" && event.state === "pending").length, volumes.length - 1);
  assert.equal(auditor.settlements()[0].status, "payable");
});

test("同卷重复送达只入账一次", () => {
  const volumes = issueBook(512);
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const totals = new ReportTotals();
  const order = [volumes[0], volumes[1], volumes[1], volumes[2], volumes[0], volumes[2]];
  const events = order.flatMap(volume => auditor.accept(volume));
  for (const event of events) {
    if (event.kind === "closed" || event.kind === "notice") {
      totals.accept(event);
    }
  }
  assert.equal(events.filter(event => event.kind === "closed").length, 1);
  assert.equal(events.filter(event => event.code === "DUPLICATE_VOLUME").length, 3);
  const snapshot = totals.snapshot();
  assert.equal(snapshot.closedShifts, 1);
  assert.equal(snapshot.stations[0].cents, expectedCents);
  assert.equal(snapshot.stations[0].shifts, 1);
  assert.deepEqual(snapshot.diagnostics, [{ code: "DUPLICATE_VOLUME", count: 3 }]);
});

test("跨卷更正与撤销都能回到具体存储卡的字节区间", () => {
  const volumes = issueBook(512);
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const closed = volumes.flatMap(volume => auditor.accept(volume)).find(event => event.kind === "closed");
  const t1 = closed.bill.tickets.find(ticket => ticket.ticket === "T-1");
  const t2 = closed.bill.tickets.find(ticket => ticket.ticket === "T-2");
  assert.ok(t1.effective.span.card.index > t1.opened.span.card.index, "更正应落在原作业之后的另一卷");
  assert.ok(t2.voided.span.card.index > t2.opened.span.card.index, "撤销应落在原作业之后的另一卷");
  const seen = new Map([[t1.effective, "correction"], [t2.voided, "void"]]);
  for (const [receipt, kind] of seen) {
    const card = volumes[receipt.span.card.index];
    assert.equal(digestOf(card), receipt.span.card.digest, "卷摘要应能对应具体存储卡");
    const frame = decodeFrame(card.subarray(receipt.span.start, receipt.span.end));
    assert.equal(frame.header.sequence, receipt.sequence);
    assert.equal(decodeRecord(frame).kind, kind);
  }
  assert.equal(closed.start.card.index, 0);
  assert.equal(closed.seal.card.index, volumes.length - 1);
  assert.deepEqual(closed.volumes.map(volume => volume.digest), volumes.map(digestOf));
  const [row] = originRows({ station: "EAST", plot: "P-1" }, closed);
  assert.equal(row.cents, correction.feeCents);
  assert.equal(row.effect.card.index, t1.effective.span.card.index);
  assert.equal(row.effect.card.digest, t1.effective.span.card.digest);
});

test("两份各自有效的不同后卷显示待查冲突，不任意择取", () => {
  const a = issueBook(512, "A");
  const b = issueBook(512, "B");
  const fork = forkPoint(a, b);
  const first = decodeVolume(a[fork]);
  const second = decodeVolume(b[fork]);
  assert.equal(first.header.index, second.header.index);
  assert.deepEqual(first.header.previous, second.header.previous, "两份后卷应声明同一前卷");
  assert.equal(hex(first.header.previous), digestOf(a[fork - 1]));
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const events = [];
  for (let i = 0; i < fork; i++) {
    events.push(...auditor.accept(a[i]));
  }
  events.push(...auditor.accept(a[fork]));
  events.push(...auditor.accept(b[fork]));
  const conflicts = events.filter(event => event.kind === "conflict");
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].kept, digestOf(a[fork]));
  assert.equal(conflicts[0].rival, digestOf(b[fork]));
  for (let i = fork + 1; i < a.length; i++) {
    events.push(...auditor.accept(a[i]));
  }
  assert.equal(events.filter(event => event.kind === "closed").length, 0, "冲突未决不得交付账单");
  const [row] = auditor.settlements();
  assert.equal(row.status, "conflict");
  assert.equal(row.payableCents, 0);
  assert.equal(row.deliveredCents, null);
  assert.deepEqual(row.rivals, [fork]);
});

test("核对结果交付后另一后卷送达：保留原结果，结算资格转为争议", () => {
  const a = issueBook(512, "A");
  const b = issueBook(512, "B");
  const fork = forkPoint(a, b);
  const auditor = new VolumeAuditor({ cardCapacity: 512 });
  const totals = new ReportTotals();
  const delivered = [];
  for (const volume of a) {
    for (const event of auditor.accept(volume)) {
      if (event.kind === "closed") {
        totals.accept(event);
        delivered.push(event);
      }
    }
  }
  assert.equal(delivered.length, 1);
  const before = totals.snapshot();
  assert.equal(before.stations[0].cents, expectedCents);
  const late = auditor.accept(b[fork]);
  assert.equal(late.length, 1);
  assert.equal(late[0].kind, "dispute");
  assert.equal(late[0].delivered, digestOf(a[fork]));
  assert.equal(late[0].rival, digestOf(b[fork]));
  assert.deepEqual(totals.snapshot(), before, "原已交付的核对结果及其证据应保留");
  assert.equal(delivered[0].bill.totalCents, expectedCents);
  const [row] = auditor.settlements();
  assert.equal(row.status, "disputed");
  assert.equal(row.deliveredCents, expectedCents, "已交付金额应保留在案");
  assert.equal(row.payableCents, 0, "争议期间阻止新增付款");
});

test("缺少前驱的待核续卷数量受配置上限控制", () => {
  const volumes = issueBook(512);
  assert.ok(volumes.length >= 3);
  const auditor = new VolumeAuditor({ cardCapacity: 512, maxPendingVolumes: 1 });
  const [first] = auditor.accept(volumes[2]);
  assert.deepEqual([first.kind, first.state], ["volume", "pending"]);
  const [overflow] = auditor.accept(volumes[1]);
  assert.equal(overflow.code, "PENDING_LIMIT");
  const [root] = auditor.accept(volumes[0]);
  assert.deepEqual([root.kind, root.state], ["volume", "linked"]);
  const cascade = auditor.accept(volumes[1]);
  assert.ok(cascade.some(event => event.kind === "volume" && event.state === "linked"));
  assert.ok(cascade.some(event => event.kind === "closed"), "前驱补齐后待核卷应级联入账");
  assert.equal(auditor.settlements()[0].payableCents, expectedCents);
});

test("同一组作业记录在 512 与 1024 容量下费用一致且等于不分卷结果", () => {
  const legacy = legacyClosed();
  for (const capacity of [512, 1024]) {
    const auditor = new VolumeAuditor({ cardCapacity: capacity });
    const closed = issueBook(capacity).flatMap(volume => auditor.accept(volume))
      .find(event => event.kind === "closed");
    assert.equal(closed.proof, legacy.proof);
    assert.equal(closed.bill.totalCents, legacy.bill.totalCents);
    assert.deepEqual(
      closed.bill.tickets.map(({ ticket, operation, plot, areaMilli, feeCents, minutes }) =>
        ({ ticket, operation, plot, areaMilli, feeCents, minutes })),
      legacy.bill.tickets.map(({ ticket, operation, plot, areaMilli, feeCents, minutes }) =>
        ({ ticket, operation, plot, areaMilli, feeCents, minutes })));
  }
});

test("CLI 分卷样例可独立送达，正序倒序重复送达都正确处理", async () => {
  const folder = await mkdtemp(join(tmpdir(), "qzj-cards-"));
  try {
    const cli = (...args) => {
      const output = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
      const rows = output.stdout.trim() ? output.stdout.trim().split("\n").map(row => JSON.parse(row)) : [];
      return { status: output.status, rows, stderr: output.stderr };
    };
    const prefix = join(folder, "book");
    const made = cli("sample-cards", prefix, "512");
    assert.equal(made.status, 0);
    assert.ok(made.rows.length >= 2);
    for (const row of made.rows) {
      assert.ok(row.bytes <= 512);
    }
    const cards = made.rows.map(row => row.path);
    const forward = cli("audit-cards", ...cards);
    assert.equal(forward.status, 0);
    const closedForward = forward.rows.filter(row => row.kind === "closed");
    assert.equal(closedForward.length, 1);
    assert.equal(forward.rows.at(-2).books[0].status, "payable");
    const reverse = cli("audit-cards", ...[...cards].reverse());
    assert.equal(reverse.status, 0);
    const closedReverse = reverse.rows.filter(row => row.kind === "closed");
    assert.equal(closedReverse.length, 1);
    assert.equal(closedReverse[0].proof, closedForward[0].proof);
    const repeated = cli("audit-cards", ...cards, ...cards);
    assert.equal(repeated.status, 2);
    assert.equal(repeated.rows.filter(row => row.kind === "closed").length, 1);
    assert.equal(repeated.rows.at(-1).closedShifts, 1);
    const help = execFileSync(process.execPath, ["dist/cli.js", "--help"], { encoding: "utf8" });
    assert.match(help, /sample-cards/);
    assert.match(help, /audit-cards/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
