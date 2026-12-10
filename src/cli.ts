import { createReadStream, createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { ArchiveReader, type AuditEvent } from "./audit/archive.js";
import { VolumeAuditor } from "./audit/volumes.js";
import { auditDemo, exampleArchive, exampleCards } from "./demo/scenario.js";
import { ReportTotals } from "./report/summary.js";
import { comparisonInput, receive, byteChunks } from "./io/receive.js";
import { compareArchives } from "./report/reconcile.js";
import { originRows } from "./report/memo.js";
import { checkIdentity, checkShift } from "./records/model.js";
import { recode } from "./io/recode.js";
import { volumeDigest } from "./wire/volume.js";

const help = [
  "丘作凭证流",
  "node dist/cli.js sample <文件>    写入一份合成作业册",
  "node dist/cli.js audit <文件>     流式核对文件，以逐行 JSON 输出",
  "node dist/cli.js compare <来件甲> <来件乙>  并列核对两份已封作业册",
  "node dist/cli.js trace <文件> <站点> <地块> [作业日]  查找入账凭证的位置",
  "node dist/cli.js recode <来件> <新文件> <1|2>  无损转写凭证",
  "node dist/cli.js sample-cards <前缀> <容量>  写出可分卡送达的分卷作业册",
  "node dist/cli.js audit-cards <存储卡...>    按送达顺序核对分卷作业册",
  "node dist/cli.js demo            展示跨站点凭证核对结果",
].join("\n");

async function output(record: unknown): Promise<void> {
  if (!process.stdout.write(JSON.stringify(record) + "\n")) {
    await once(process.stdout, "drain");
  }
}

async function audit(input: string): Promise<number> {
  const reader = new ArchiveReader();
  const totals = new ReportTotals();
  async function report(events: AuditEvent[]) {
    for (const event of events) {
      const included = totals.accept(event);
      await output(event.kind === "closed" ? { ...event, included } : event);
    }
  }
  for await (const chunk of createReadStream(input, { highWaterMark: 16384 })) {
    if (!(chunk instanceof Uint8Array)) {
      throw new Error("读取结果不是字节");
    }
    await report(reader.push(chunk));
  }
  await report(reader.finish());
  const snapshot = totals.snapshot();
  await output({ kind: "totals", ...snapshot, peakBufferedBytes: reader.decoder.peakPending });
  return snapshot.warnings ? 2 : 0;
}

async function compare(leftPath: string, rightPath: string): Promise<number> {
  const first = await comparisonInput(leftPath);
  const second = await comparisonInput(rightPath);
  const differences = compareArchives(first.closed, second.closed);
  const incomplete = first.totalDiagnostics + second.totalDiagnostics;
  for (const row of differences) {
    await output({ kind: "comparison", ...row });
  }
  await output({ kind: "comparison-totals", groups: differences.length,
    leftDiagnostics: first.totalDiagnostics, rightDiagnostics: second.totalDiagnostics });
  return incomplete || differences.some(row => row.decision !== "exact" && row.decision !== "same-bill") ? 2 : 0;
}

async function trace(file: string, station: string, plot: string, dayText?: string): Promise<number> {
  checkIdentity(station, "站点");
  checkIdentity(plot, "地块");
  const day = dayText === undefined ? undefined : Number(dayText);
  if (day !== undefined) {
    checkShift({ kind: "shift", station, day, tariff: 1, operator: "核对" });
  }
  let warnings = 0;
  let count = 0;
  for await (const event of receive(byteChunks(createReadStream(file, { highWaterMark: 16384 })))) {
    if (event.kind === "notice") {
      warnings++;
      continue;
    }
    for (const row of originRows({ station, plot, day }, event)) {
      await output({ kind: "origin", ...row });
      count++;
    }
  }
  await output({ kind: "trace-totals", count, warnings });
  return warnings ? 2 : count ? 0 : 3;
}

async function auditCards(paths: string[]): Promise<number> {
  const auditor = new VolumeAuditor();
  const totals = new ReportTotals();
  let issues = 0;
  for (const path of paths) {
    const bytes = await readFile(path);
    for (const event of auditor.accept(bytes)) {
      if (event.kind === "closed" || event.kind === "notice") {
        totals.accept(event);
      } else if (event.kind !== "volume") {
        issues++;
      }
      await output(event);
    }
  }
  const books = auditor.settlements();
  await output({ kind: "settlements", books });
  const snapshot = totals.snapshot();
  await output({ kind: "totals", ...snapshot });
  const blocked = books.some(row => row.status === "conflict" || row.status === "disputed" || row.status === "rejected");
  return snapshot.warnings || issues || blocked ? 2 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [action, path] = argv;
  if (action === "--help" && argv.length === 1) {
    process.stdout.write(help + "\n");
    return 0;
  }
  if (action === "demo" && argv.length === 1) {
    const result = auditDemo();
    if (result.totals.closedShifts !== 2 || result.totals.warnings ||
        result.totals.stations.find(row => row.station === "EAST")?.cents !== 1020 ||
        result.totals.stations.find(row => row.station === "WEST")?.cents !== 0) {
      throw new Error("作业册结果未达到合成案例的核对目标");
    }
    await output(result);
    return 0;
  }
  if (action === "sample" && path && argv.length === 2) {
    await pipeline(Readable.from([exampleArchive()]), createWriteStream(path, { flags: "wx" }));
    return 0;
  }
  if (action === "audit" && path && argv.length === 2) {
    return audit(path);
  }
  if (action === "compare" && path && argv[2] && argv.length === 3) {
    return compare(path, argv[2]);
  }
  if (action === "trace" && path && argv[2] && argv[3] && argv.length <= 5) {
    return trace(path, argv[2], argv[3], argv[4]);
  }
  if (action === "recode" && path && argv[2] && (argv[3] === "1" || argv[3] === "2") && argv.length === 4) {
    const result = await recode(path, argv[2], argv[3] === "1" ? 1 : 2);
    await output({ kind: "recoded", ...result });
    return 0;
  }
  if (action === "sample-cards" && path && argv[2] && argv.length === 3) {
    const capacity = Number(argv[2]);
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error("存储卡容量须为正整数");
    }
    const volumes = exampleCards(capacity);
    for (let index = 0; index < volumes.length; index++) {
      const file = `${path}.${index + 1}.card`;
      await writeFile(file, volumes[index]!, { flag: "wx" });
      await output({ kind: "card", path: file, bytes: volumes[index]!.length,
        digest: Buffer.from(volumeDigest(volumes[index]!)).toString("hex") });
    }
    return 0;
  }
  if (action === "audit-cards" && argv.length >= 2) {
    return auditCards(argv.slice(1));
  }
  process.stderr.write(help + "\n");
  return 64;
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
}).catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : "无法办理凭证核对") + "\n");
  process.exitCode = 1;
});
