import { checkInt, FormatError } from "../wire/bytes.js";

export const operations = ["till", "sow", "crop-care", "harvest", "haul"] as const;
export type Operation = typeof operations[number];

export interface Shift {
  kind: "shift";
  station: string;
  day: number;
  tariff: number;
  operator: string;
}
export interface JobDetails {
  plot: string;
  operation: Operation;
  areaMilli: number;
  minutes: number;
  feeCents: number;
  note?: string;
}
export interface Job extends JobDetails {
  kind: "job";
  ticket: string;
}
export interface Correction extends JobDetails {
  kind: "correction";
  ticket: string;
  previousSequence: number;
  reason: string;
}
export interface Void {
  kind: "void";
  ticket: string;
  previousSequence: number;
  reason: string;
}
export interface Seal {
  kind: "seal";
  count: number;
  proof: Uint8Array;
}
export interface Unlisted {
  kind: "unlisted";
  code: number;
  content: Uint8Array;
}
export type Record = Shift | Job | Correction | Void | Seal | Unlisted;
export type EntryRecord = Job | Correction;

export function checkIdentity(value: string, field: string): string {
  if (typeof value !== "string" || !/^[A-Z0-9][A-Z0-9-]{0,23}$/.test(value)) {
    throw new FormatError("IDENTITY", field + "须使用大写字母、数字或连字符");
  }
  return value;
}

export function checkShift(record: Shift): Shift {
  checkIdentity(record.station, "服务站编号");
  checkInt(record.day, 20000101, 20991231, "作业日");
  const day = String(record.day);
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(4, 6));
  const date = Number(day.slice(6, 8));
  const actual = new Date(Date.UTC(year, month - 1, date));
  if (actual.getUTCMonth() !== month - 1 || actual.getUTCDate() !== date) {
    throw new FormatError("DATE", "作业日不是有效日期");
  }
  checkInt(record.tariff, 1, 50000, "每亩费率（分）");
  return record;
}

export function checkDetails(record: JobDetails): JobDetails {
  checkIdentity(record.plot, "地块编号");
  if (!operations.includes(record.operation)) {
    throw new FormatError("OPERATION", "未知农事作业类别");
  }
  checkInt(record.areaMilli, 1, 4000000, "面积（千分之一亩）");
  checkInt(record.minutes, 1, 1440, "作业分钟数");
  checkInt(record.feeCents, 0, 200000000, "凭证金额（分）");
  return record;
}

export function applicableFee(shift: Shift, record: JobDetails): number {
  return Math.floor((shift.tariff * record.areaMilli + 500) / 1000);
}

export function operationNumber(operation: Operation): number {
  return operations.indexOf(operation) + 1;
}

export function knownOperation(number: number): Operation {
  const value = operations[number - 1];
  if (!value) {
    throw new FormatError("OPERATION", "未知农事作业类别");
  }
  return value;
}
