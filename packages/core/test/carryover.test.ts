import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compareValues, validateExtraction, type LlmExtraction } from "../src/index.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const v1Text = fixture("invoice-001.txt");
const v2Text = fixture("invoice-001.v2.txt");

// What a well-behaved model returns for each version.
const v1Llm: LlmExtraction = {
  invoice_number: { value: "INV-2025-0847", evidence: "Invoice Number: INV-2025-0847", gap_reason: null },
  issue_date: { value: "2025-09-14", evidence: "Issue Date: 2025-09-14", gap_reason: null },
  due_date: { value: "2025-10-14", evidence: "Due Date: 2025-10-14", gap_reason: null },
  vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC", gap_reason: null },
  total_amount: { value: "5230.29", evidence: "Total Due: $5,230.29", gap_reason: null },
};
const v2Llm: LlmExtraction = {
  ...v1Llm,
  due_date: { value: "2025-11-13", evidence: "Due Date: 2025-11-13", gap_reason: null },
  total_amount: { value: "6126.45", evidence: "Total Due: $6,126.45", gap_reason: null },
};

function compareAll(prevLlm: LlmExtraction, nextLlm: LlmExtraction) {
  const prev = validateExtraction("invoice", prevLlm, v1Text);
  const next = validateExtraction("invoice", nextLlm, v2Text);
  return Object.fromEntries(
    next.map((n) => [n.field, compareValues(n.fieldType, prev.find((p) => p.field === n.field), n, v2Text)]),
  );
}

describe("carry-over on the real invoice v1 -> v2 (golden)", () => {
  it("marks exactly due_date and total_amount as changed", () => {
    expect(compareAll(v1Llm, v2Llm)).toEqual({
      invoice_number: "unchanged",
      issue_date: "unchanged",
      due_date: "changed",
      vendor_name: "unchanged",
      total_amount: "changed",
    });
  });

  it("still treats a value as unchanged when the model quotes a different passage for the same fact", () => {
    // v2 mentions 2025-09-14 a second time; the old quote is still present verbatim.
    const drifted: LlmExtraction = {
      ...v2Llm,
      issue_date: { value: "2025-09-14", evidence: "supersedes the version issued on 2025-09-14", gap_reason: null },
    };
    expect(compareAll(v1Llm, drifted).issue_date).toBe("unchanged");
  });

  it("is case-insensitive for string values", () => {
    const cased: LlmExtraction = {
      ...v2Llm,
      vendor_name: { value: "Meridian Office Supplies LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC", gap_reason: null },
    };
    expect(compareAll(v1Llm, cased).vendor_name).toBe("unchanged");
  });
});

describe("compareValues edge cases", () => {
  const text = "Total Due: $10.00";
  it("is 'new' with no previous value", () => {
    expect(compareValues("money", undefined, { value: "10.00", evidence: "Total Due: $10.00" }, text)).toBe("new");
  });
  it("treats a gap on either side as changed", () => {
    expect(compareValues("money", { value: null, evidence: null }, { value: "10.00", evidence: "Total Due: $10.00" }, text)).toBe("changed");
    expect(compareValues("money", { value: "10.00", evidence: "Total Due: $10.00" }, { value: null, evidence: null }, text)).toBe("changed");
  });
  it("same value but the old passage is gone -> changed", () => {
    expect(
      compareValues("money", { value: "10.00", evidence: "Amount: $10.00" }, { value: "10.00", evidence: "Total Due: $10.00" }, text),
    ).toBe("changed");
  });
});
