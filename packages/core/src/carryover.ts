import type { FieldType } from "./fields.js";
import { normalize } from "./normalize.js";
import { sameValue } from "./values.js";

/**
 * Carry-over decision for one field between the previous extracted version (P)
 * and the new version (N). See DECISIONS.md #10.
 *
 *   unchanged  ⇔  both have a value
 *              ∧  canonical values are equal
 *              ∧  (same normalized quote  ∨  P's quote still appears verbatim in N's text)
 *
 * Position-independent on purpose: inserted paragraphs shift offsets around.
 * Anything uncertain is "changed" (→ pending): we err toward re-review.
 */
export type Comparison = "new" | "unchanged" | "changed";

export interface ComparableValue {
  value: string | null;
  evidence: string | null;
}

export function compareValues(
  type: FieldType,
  prev: ComparableValue | undefined,
  next: ComparableValue,
  nextText: string,
): Comparison {
  if (!prev) return "new";
  if (prev.value === null || next.value === null) return "changed";
  if (prev.evidence === null || next.evidence === null) return "changed";
  if (!sameValue(type, prev.value, next.value)) return "changed";
  const prevQuote = normalize(prev.evidence);
  if (prevQuote === normalize(next.evidence)) return "unchanged";
  if (normalize(nextText).includes(prevQuote)) return "unchanged";
  return "changed";
}
