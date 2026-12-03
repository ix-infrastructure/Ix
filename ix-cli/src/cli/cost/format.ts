// Copyright 2026 Ix Infrastructure Inc.

/** Formatting and time shared by `ix cost` and the hint `ix install` prints. */

export const DAY_MS = 86_400_000;

/** A whole number with thousands separators. */
export function grouped(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Dollars: cents below $100, whole dollars with separators above. */
export function usd(n: number): string {
  const abs = Math.abs(n);
  return `${n < 0 ? "-" : ""}$${abs >= 100 ? grouped(abs) : abs.toFixed(2)}`;
}
