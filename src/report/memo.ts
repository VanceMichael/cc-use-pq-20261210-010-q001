import type { ClosedShift } from "../audit/archive.js";

export interface TraceRow {
  machine: number;
  station: string;
  day: number;
  ticket: string;
  proof: string;
  source: { start: number; end: number };
  opening: { start: number; end: number };
  effect: { start: number; end: number };
  seal: { start: number; end: number };
  withdrawn: boolean;
  cents: number;
}

export interface TraceQuery {
  station: string;
  plot: string;
  day?: number;
}

export function matchesTrace(query: TraceQuery, shift: ClosedShift): boolean {
  return query.station === shift.bill.station &&
    (query.day === undefined || query.day === shift.bill.day);
}

export function originRows(query: TraceQuery, shift: ClosedShift): TraceRow[] {
  if (!matchesTrace(query, shift)) {
    return [];
  }
  const result: TraceRow[] = [];
  for (const state of shift.bill.tickets) {
    if (state.plot !== query.plot) {
      continue;
    }
    result.push({
      machine: shift.machine,
      station: shift.bill.station,
      day: shift.bill.day,
      ticket: state.ticket,
      proof: shift.proof,
      source: shift.start,
      opening: state.opened.span,
      effect: (state.voided ?? state.effective).span,
      seal: shift.seal,
      withdrawn: Boolean(state.voided),
      cents: state.voided ? 0 : state.feeCents,
    });
  }
  return result;
}
