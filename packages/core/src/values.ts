import type { FieldType } from "./fields.js";
import { normalize } from "./normalize.js";

/**
 * Type-aware canonical forms for extracted values, so that "$5,230.29" and
 * "5230.29" compare equal, and dates are always ISO YYYY-MM-DD.
 */

export type CanonicalResult = { ok: true; value: string } | { ok: false; reason: string };

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function isoIfValid(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** All dates mentioned in a piece of text, as ISO strings. */
export function findDates(text: string): string[] {
  const out: string[] = [];
  const push = (v: string | null) => v && out.push(v);
  for (const m of text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) {
    push(isoIfValid(+m[1]!, +m[2]!, +m[3]!));
  }
  for (const m of text.matchAll(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "gi"))) {
    push(isoIfValid(+m[3]!, MONTHS[m[1]!.slice(0, 3).toLowerCase()]!, +m[2]!));
  }
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})\\s+${MONTH_RE}\\.?,?\\s+(\\d{4})\\b`, "gi"))) {
    push(isoIfValid(+m[3]!, MONTHS[m[2]!.slice(0, 3).toLowerCase()]!, +m[1]!));
  }
  // US style M/D/YYYY
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    push(isoIfValid(+m[3]!, +m[1]!, +m[2]!));
  }
  return out;
}

/** All numbers mentioned in a piece of text (commas stripped). */
export function findNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/,/g, ""));
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function parseNumeric(raw: string): number | null {
  const cleaned = raw.replace(/[\s,$€£%]|USD|EUR|GBP/gi, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function canonicalize(type: FieldType, raw: string): CanonicalResult {
  const v = normalize(raw);
  if (v.length === 0) return { ok: false, reason: "empty value" };
  switch (type) {
    case "string":
      return { ok: true, value: v };
    case "money": {
      const n = parseNumeric(v);
      return n === null ? { ok: false, reason: `"${raw}" is not a valid money amount` } : { ok: true, value: n.toFixed(2) };
    }
    case "percent":
    case "number": {
      const n = parseNumeric(v);
      return n === null ? { ok: false, reason: `"${raw}" is not a valid ${type}` } : { ok: true, value: String(n) };
    }
    case "date": {
      const d = findDates(v);
      return d.length === 1 && normalize(v).length <= 30
        ? { ok: true, value: d[0]! }
        : { ok: false, reason: `"${raw}" is not a valid date` };
    }
  }
}

/** Is a canonical value actually supported by (present in) its evidence quote? */
export function isSupportedBy(type: FieldType, canonical: string, evidence: string): boolean {
  const ev = normalize(evidence);
  switch (type) {
    case "string":
      return ev.toLowerCase().includes(canonical.toLowerCase());
    case "money":
    case "percent":
    case "number": {
      const target = Number(canonical);
      return findNumbers(ev).some((n) => Math.abs(n - target) < 1e-9);
    }
    case "date":
      return findDates(ev).includes(canonical);
  }
}

/** Equality of two canonical values of the same type. */
export function sameValue(type: FieldType, a: string, b: string): boolean {
  return type === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
