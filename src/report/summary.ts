import type { AuditEvent, ClosedShift, Notice } from "../audit/archive.js";

interface StationTotal {
  station: string;
  day: number;
  cents: number;
  tickets: number;
  shifts: number;
}

export class ReportTotals {
  private readonly stations = new Map<string, StationTotal>();
  private readonly accepted = new Set<string>();
  private readonly faultCounts = new Map<string, number>();
  private warnings = 0;

  accept(event: AuditEvent): boolean {
    if (event.kind === "notice") {
      this.count(event);
      return false;
    }
    const key = [event.machine, event.bill.station, event.bill.day, event.proof].join(":");
    if (this.accepted.has(key)) {
      this.count({ kind: "notice", code: "DUPLICATE_SHIFT", detail: "本次汇总已计入相同作业册",
        span: event.seal, machine: event.machine });
      return false;
    }
    this.accepted.add(key);
    this.addBill(event);
    return true;
  }

  private count(notice: Notice): void {
    this.warnings++;
    this.faultCounts.set(notice.code, 1 + (this.faultCounts.get(notice.code) ?? 0));
  }

  private addBill(shift: ClosedShift): void {
    const { station, day, totalCents, activeTickets } = shift.bill;
    const key = station + ":" + day;
    const value = this.stations.get(key) ?? { station, day, cents: 0, tickets: 0, shifts: 0 };
    value.cents += totalCents;
    value.tickets += activeTickets;
    value.shifts++;
    this.stations.set(key, value);
  }

  snapshot() {
    return {
      closedShifts: this.accepted.size,
      warnings: this.warnings,
      stations: [...this.stations.values()].sort((a, b) => a.day - b.day || a.station.localeCompare(b.station, "en")),
      diagnostics: [...this.faultCounts].sort(([a], [b]) => a.localeCompare(b, "en"))
        .map(([code, count]) => ({ code, count })),
    };
  }
}
