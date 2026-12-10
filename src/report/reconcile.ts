import type { ClosedShift } from "../audit/archive.js";
import type { Span } from "../wire/stream.js";

export interface ReceiptEvidence {
  sequence: number;
  revision: number;
  span: Span;
}
interface Difference {
  ticket: string;
  decision: "only-left" | "only-right" | "active-status" | "business-fields";
  changed: string[];
  left: ReceiptEvidence | null;
  right: ReceiptEvidence | null;
}

type Ticket = ClosedShift["bill"]["tickets"][number];
type ShiftKey = Pick<ClosedShift, "machine"> & Pick<ClosedShift["bill"], "station" | "day" | "operator">;

function key(shift: ClosedShift): string {
  const { day, station, operator } = shift.bill;
  return JSON.stringify([shift.machine, station, day, operator]);
}

function stamp(value?: Ticket): ReceiptEvidence | null {
  return value ? value.voided ?? value.effective : null;
}

function ticketChanges(left: Ticket, right: Ticket): string[] {
  const keys = ["operation", "plot", "areaMilli", "feeCents", "minutes", "note"] as const;
  return keys.filter(property => left[property] !== right[property]);
}

export function compareTickets(left: readonly Ticket[], right: readonly Ticket[]): Difference[] {
  const byLeft = new Map(left.map(value => [value.ticket, value]));
  const byRight = new Map(right.map(value => [value.ticket, value]));
  const ids = [...new Set([...byLeft.keys(), ...byRight.keys()])].sort();
  const differences: Difference[] = [];
  for (const ticket of ids) {
    const first = byLeft.get(ticket);
    const second = byRight.get(ticket);
    const refs = { ticket, left: stamp(first), right: stamp(second) };
    if (!first || !second) {
      differences.push({ ...refs, decision: first ? "only-left" : "only-right", changed: [] });
      continue;
    }
    if (Boolean(first.voided) !== Boolean(second.voided)) {
      differences.push({ ...refs, decision: "active-status", changed: ["voided", ...ticketChanges(first, second)] });
      continue;
    }
    const changed = ticketChanges(first, second);
    if (changed.length) {
      differences.push({ ...refs, decision: "business-fields", changed });
    }
  }
  return differences;
}

interface BookGroup {
  identity: ShiftKey;
  copies: Map<string, ClosedShift>;
}
type Groups = Map<string, BookGroup>;

function orderedPairs(groups: Groups): [string, BookGroup][] {
  return [...groups].sort((a, b) => a[0].localeCompare(b[0], "en"));
}

function groupShifts(shifts: Iterable<ClosedShift>): Groups {
  const groups: Groups = new Map();
  for (const shift of shifts) {
    const id = key(shift);
    const { station, day, operator } = shift.bill;
    const group = groups.get(id) ?? { identity: { machine: shift.machine, station, day, operator },
      copies: new Map() };
    if (!group.copies.has(shift.proof)) {
      group.copies.set(shift.proof, shift);
    }
    groups.set(id, group);
  }
  return new Map(orderedPairs(groups));
}

export interface BookComparison {
  identity: ShiftKey;
  decision: "exact" | "same-bill" | "different-bill" | "only-left" | "only-right" | "ambiguous";
  leftProofs: string[];
  rightProofs: string[];
  differences: Difference[];
}

export function compareArchives(left: Iterable<ClosedShift>, right: Iterable<ClosedShift>): BookComparison[] {
  const a = groupShifts(left);
  const b = groupShifts(right);
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort();
  return ids.map(id => {
    const first = a.get(id);
    const second = b.get(id);
    const info = (first ?? second)!.identity;
    const leftProofs = [...(first?.copies.keys() ?? [])].sort();
    const rightProofs = [...(second?.copies.keys() ?? [])].sort();
    const result = { identity: info, leftProofs, rightProofs, differences: [] };
    if (!first || !second) {
      return { ...result, decision: first ? "only-left" : "only-right" };
    }
    if (leftProofs.length !== 1 || rightProofs.length !== 1) {
      return { ...result, decision: "ambiguous" };
    }
    if (leftProofs[0] === rightProofs[0]) {
      return { ...result, decision: "exact" };
    }
    const previous = first.copies.get(leftProofs[0]!)!;
    const current = second.copies.get(rightProofs[0]!)!;
    const differences = compareTickets(previous.bill.tickets, current.bill.tickets);
    return { ...result, differences, decision: differences.length ? "different-bill" : "same-bill" };
  });
}
