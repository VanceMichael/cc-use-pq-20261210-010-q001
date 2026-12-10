import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveReader } from "../dist/audit/archive.js";
import { ShiftIssuer } from "../dist/audit/issuer.js";
import { concatenate } from "../dist/wire/bytes.js";
import { comparisonInput, receive, byteChunks } from "../dist/io/receive.js";
import { recode } from "../dist/io/recode.js";
import { compareArchives } from "../dist/report/reconcile.js";
import { originRows } from "../dist/report/memo.js";
import { exampleArchive } from "../dist/demo/scenario.js";

const shift = { kind: "shift", station: "NORTH", day: 20261210, tariff: 1300, operator: "颜师傅" };
const work = { kind: "job", ticket: "T-77", plot: "P-33", operation: "sow",
  areaMilli: 1000, minutes: 73, feeCents: 1300 };
const wrong = (code) => (error) => error?.code === code;

async function sandbox(run) {
  const folder = await mkdtemp(join(tmpdir(), "qzj-check-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

function cli(...args) {
  const output = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
  const rows = output.stdout.trim() ? output.stdout.trim().split("\n") : [];
  return { status: output.status, rows: rows.map(row => JSON.parse(row)), stderr: output.stderr };
}

function encode(records, revision = 2) {
  const issuer = new ShiftIssuer(8, shift);
  return concatenate([issuer.start(revision), ...records.map(record => issuer.write(record, revision)),
    issuer.seal(revision)]);
}

function decode(buffer) {
  const reader = new ArchiveReader();
  return [...reader.push(buffer), ...reader.finish()];
}

test("正式命令写出样例并拒绝覆盖已有文件", async () => {
  await sandbox(async folder => {
    const name = join(folder, "sample.workpack");
    assert.equal(cli("sample", name).status, 0);
    assert.deepEqual(await readFile(name), Buffer.from(exampleArchive()));
    const other = cli("sample", name);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /EEXIST/);
    assert.deepEqual(await readFile(name), Buffer.from(exampleArchive()));
    const result = cli("audit", name);
    assert.equal(result.status, 0);
    assert.equal(result.rows.length, 3);
    assert.equal(result.rows[0].kind, "closed");
    assert.equal(result.rows[0].included, true);
    assert.equal(result.rows[1].included, true);
    assert.equal(result.rows[2].closedShifts, 2);
    assert.equal(result.rows[2].warnings, 0);
  });
});

test("CLI 的账单、来源查询与损坏结果有稳定退出码", async () => {
  await sandbox(async folder => {
    const file = join(folder, "baseline.workpack");
    await writeFile(file, encode([work]));
    const output = cli("trace", file, "NORTH", "P-33", "20261210");
    assert.equal(output.status, 0);
    assert.equal(output.rows[0].ticket, "T-77");
    assert.equal(output.rows[0].cents, 1300);
    assert.equal(output.rows[1].count, 1);
    assert.equal(cli("trace", file, "NORTH", "P-66", "20261210").status, 3);
    assert.equal(cli("trace", file, "NORTH", "P-33", "20261211").status, 3);
    assert.equal(cli("trace", file, "north", "P-33").status, 1);
    assert.equal(cli("trace", file, "NORTH", "P-33", "20260229").status, 1);
    const truncated = join(folder, "tail.workpack");
    await writeFile(truncated, encode([work]).subarray(0, -7));
    const failure = cli("audit", truncated);
    assert.equal(failure.status, 2);
    assert.deepEqual(failure.rows.map(row => row.code ?? row.kind),
      ["BODY_SHORT", "UNSEALED", "totals"]);
    assert.equal(failure.rows[2].closedShifts, 0);
  });
});

test("对读同账异版及同日多册歧义", async () => {
  await sandbox(async folder => {
    const legacy = join(folder, "old.workpack");
    const modern = join(folder, "modern.workpack");
    const changed = join(folder, "changed.workpack");
    const repeated = join(folder, "repeated.workpack");
    await writeFile(legacy, encode([work], 1));
    await writeFile(modern, encode([work], 2));
    await writeFile(changed, encode([{ ...work, minutes: 44 }], 2));
    await writeFile(repeated, concatenate([encode([work], 2), encode([{ ...work, minutes: 44 }], 2)]));
    const left = await comparisonInput(legacy);
    const right = await comparisonInput(modern);
    assert.equal(left.totalDiagnostics, 0);
    assert.equal(right.closed.length, 1);
    assert.equal(compareArchives(left.closed, right.closed)[0].decision, "same-bill");
    const result = cli("compare", modern, changed);
    assert.equal(result.status, 2);
    assert.equal(result.rows[0].decision, "different-bill");
    assert.deepEqual(result.rows[0].differences[0].changed, ["minutes"]);
    const ambiguity = cli("compare", modern, repeated);
    assert.equal(ambiguity.rows[0].decision, "ambiguous");
    assert.equal(ambiguity.rows[0].rightProofs.length, 2);
    assert.equal(ambiguity.rows[1].groups, 1);
  });
});

test("转写后独立封册，合规旧版和新版的台账相同", async () => {
  await sandbox(async folder => {
    const legacy = join(folder, "input");
    const modern = join(folder, "output");
    const original = encode([work, { kind: "unlisted", code: 200, content: new Uint8Array(500).fill(7) }], 1);
    await writeFile(legacy, original);
    const stats = await recode(legacy, modern, 2);
    const output = await readFile(modern);
    assert.equal(stats.sourceBooks, 1);
    assert.equal(stats.writtenFrames, 4);
    assert.equal(stats.bytesWritten, output.length);
    assert.ok(output.length < original.length);
    const given = decode(original);
    const converted = decode(output);
    assert.notEqual(given[0].proof, converted[0].proof);
    assert.equal(converted[0].optionalCount, 1);
    assert.equal(compareArchives(given, converted)[0].decision, "same-bill");
    assert.deepEqual((await readdir(folder)).sort(), ["input", "output"]);
  });
});

test("无法无损转写或有半写来件时不暴露临时成果", async () => {
  await sandbox(async folder => {
    const modern = join(folder, "input");
    const legacy = join(folder, "output");
    await writeFile(modern, encode([{ ...work, note: "紧邻沟渠" }]));
    await assert.rejects(recode(modern, legacy, 1), wrong("DOWNGRADE"));
    assert.deepEqual(await readdir(folder), ["input"]);
    await writeFile(modern, encode([work]).subarray(0, -1));
    await assert.rejects(recode(modern, legacy, 2), wrong("RECODE_SOURCE"));
    assert.deepEqual(await readdir(folder), ["input"]);
    await writeFile(modern, encode([work]));
    await writeFile(legacy, "已有文件");
    await assert.rejects(recode(modern, legacy, 2), { code: "EEXIST" });
    assert.equal(await readFile(legacy, "utf8"), "已有文件");
  });
});

test("逐字节输入输出真实封册并保留撤销依据", async () => {
  const input = encode([work, { kind: "void", ticket: work.ticket, previousSequence: 2, reason: "更换操作员" }]);
  const source = (async function* () {
    for (let index = 0; index < input.length; index++) {
      yield input.subarray(index, index + 1);
    }
  })();
  const generator = receive(source);
  const { value, done } = await generator.next();
  assert.equal(done, false);
  assert.equal(value.kind, "closed");
  const [row] = originRows({ station: "NORTH", plot: work.plot, day: 20261210 }, value);
  assert.equal(row.withdrawn, true);
  assert.equal(row.cents, 0);
  assert.equal(row.effect.end, value.seal.start);
  const end = await generator.next();
  assert.equal(end.done, true);
  assert.ok(end.value > 0 && end.value < input.length);
  await assert.rejects(byteChunks((async function* () { yield "字符串"; })()).next(), wrong("INPUT_BYTES"));
});

test("帮助和实际验收使用正式入口", () => {
  const usage = execFileSync(process.execPath, ["dist/cli.js", "--help"], { encoding: "utf8" });
  assert.match(usage, /丘作凭证流/);
  assert.match(usage, /recode/);
  const result = cli("demo");
  assert.equal(result.status, 0);
  assert.equal(result.rows[0].totals.closedShifts, 2);
  assert.equal(result.rows[0].events[0].bill.totalCents, 0);
});
