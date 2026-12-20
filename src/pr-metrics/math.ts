import type { DeliveryWindow } from './types.js';

export function windowToDays(window: DeliveryWindow): number {
  switch (window) {
    case '7d': return 7;
    case '30d': return 30;
    case '90d': return 90;
    case '180d': return 180;
  }
}

export function round1(n: number): number {
  return Number(n.toFixed(1));
}

export function round2(n: number): number {
  return Number(n.toFixed(2));
}

/**
 * Standard linear-interpolated percentile (NIST / R-7) over numeric values.
 */
export function percentile(values: number[], p: number): number | null {
  const valid = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!valid.length) return null;
  if (valid.length === 1) return Number(valid[0]!.toFixed(2));
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (valid.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const loVal = valid[lo]!;
  const hiVal = valid[hi]!;
  const result = lo === hi ? loVal : loVal + (hiVal - loVal) * (rank - lo);
  return Number(result.toFixed(2));
}

export function pct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return round1((numerator / denominator) * 100);
}

export function pct2(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return round2((numerator / denominator) * 100);
}

export function hoursBetween(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, (end - start) / 3_600_000);
}

/**
 * Escapes a value for RFC 4180 CSV and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, tab/CR leading characters) in string cells.
 * Numbers stay numeric; empty/null values become an empty cell.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
