import { FormatError } from "../wire/bytes.js";
import type { Span } from "../wire/stream.js";
import { applicableFee, type EntryRecord, type Shift, type Void } from "../records/model.js";

export interface Receipt {
  sequence: number;
  revision: number;
  span: Span;
}
export interface Ticket {
  value: EntryRecord;
  opened: Receipt;
  effective: Receipt;
  voided?: Receipt;
}
export const MAX_TICKETS_PER_SHIFT = 4000;

function fail(code: string, ticket: string, reason: string): never {
  throw new FormatError(code, ticket + "：" + reason);
}

export class WorkRegister {
  private readonly entries = new Map<string, Ticket>();
  constructor(readonly shift: Shift) {}

  set(value: EntryRecord, receipt: Receipt): void {
    if (value.feeCents !== applicableFee(this.shift, value)) {
      fail("TARIFF", value.ticket, "金额与本册费率和登记面积不符");
    }
    const previous = this.entries.get(value.ticket);
    if (value.kind === "job") {
      if (previous) {
        fail("TICKET_EXISTS", value.ticket, "作业编号已登记");
      }
      if (this.entries.size >= MAX_TICKETS_PER_SHIFT) {
        fail("TICKET_LIMIT", value.ticket, "本册作业数超限");
      }
      this.entries.set(value.ticket, { value, opened: receipt, effective: receipt });
      return;
    }
    if (!previous || previous.voided || value.previousSequence !== previous.effective.sequence) {
      fail("CORRECTION_REF", value.ticket, "更正必须指向仍有效的最近一张凭证");
    }
    if (value.plot !== previous.value.plot || value.operation !== previous.value.operation) {
      fail("CORRECTION_SCOPE", value.ticket, "更正不能改变原地块或工种");
    }
    this.entries.set(value.ticket, { value, opened: previous.opened, effective: receipt });
  }

  cancel(value: Void, receipt: Receipt): void {
    const previous = this.entries.get(value.ticket);
    if (!previous || previous.voided || value.previousSequence !== previous.effective.sequence) {
      fail("VOID_REF", value.ticket, "撤销必须指向仍有效的最近一张凭证");
    }
    this.entries.set(value.ticket, { ...previous, voided: receipt });
  }

  summary() {
    const active = [...this.entries.values()].filter(ticket => !ticket.voided);
    const plots = new Map<string, { areaMilli: number; minutes: number; feeCents: number }>();
    for (const { value } of active) {
      const aggregate = plots.get(value.plot) ?? { areaMilli: 0, minutes: 0, feeCents: 0 };
      aggregate.areaMilli += value.areaMilli;
      aggregate.minutes += value.minutes;
      aggregate.feeCents += value.feeCents;
      plots.set(value.plot, aggregate);
    }
    return {
      station: this.shift.station,
      day: this.shift.day,
      operator: this.shift.operator,
      totalCents: active.reduce((sum, entry) => sum + entry.value.feeCents, 0),
      activeTickets: active.length,
      voidedTickets: this.entries.size - active.length,
      plots: [...plots].sort(([a], [b]) => a.localeCompare(b, "en")).map(([plot, totals]) => ({ plot, ...totals })),
      tickets: [...this.entries].sort(([a], [b]) => a.localeCompare(b, "en")).map(([ticket, state]) => ({
        ticket,
        opened: state.opened,
        effective: state.effective,
        voided: state.voided ?? null,
        operation: state.value.operation,
        plot: state.value.plot,
        areaMilli: state.value.areaMilli,
        feeCents: state.value.feeCents,
        minutes: state.value.minutes,
        ...(state.value.note !== undefined ? { note: state.value.note } : {}),
      })),
    };
  }
}
