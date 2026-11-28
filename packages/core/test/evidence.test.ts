import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EXPECTED_FIELDS,
  canonicalize,
  findNormalized,
  validateExtraction,
  validateField,
  type FieldDef,
} from "../src/index.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const invoiceV1 = fixture("invoice-001.txt");
const lease = fixture("lease-excerpt-001.txt");

const money: FieldDef = { field: "total_amount", type: "money" };
const date: FieldDef = { field: "due_date", type: "date" };

describe("field definitions", () => {
  it("match fixtures/expected-fields.json", () => {
    const json = JSON.parse(readFileSync(new URL("../../../fixtures/expected-fields.json", import.meta.url), "utf8"));
    expect(EXPECTED_FIELDS).toEqual(json);
  });
});

describe("findNormalized", () => {
  it("matches across line breaks / repeated whitespace and maps back to original offsets", () => {
    const text = "This revised invoice supersedes the version issued on 2025-09-14 and\nreflects two additional";
    const span = findNormalized(text, "issued on 2025-09-14 and reflects two");
    expect(span).not.toBeNull();
    expect(text.slice(span!.start, span!.end)).toBe("issued on 2025-09-14 and\nreflects two");
  });

  it("treats smart quotes as straight quotes but is case-sensitive", () => {
    expect(findNormalized('between Harborview Residential LP ("Landlord")', "LP (“Landlord”)")).not.toBeNull();
    expect(findNormalized("Total Due: $5,230.29", "total due: $5,230.29")).toBeNull();
  });
});

describe("validateField", () => {
  it("accepts a verbatim quote and canonicalizes the value", () => {
    const v = validateField(money, { value: "$5,230.29", evidence: "Total Due: $5,230.29", gap_reason: null }, invoiceV1);
    expect(v.gapReason).toBeNull();
    expect(v.value).toBe("5230.29");
    expect(invoiceV1.slice(v.evidenceStart!, v.evidenceEnd!)).toBe("Total Due: $5,230.29");
  });

  it("turns a hallucinated quote into a gap", () => {
    const v = validateField(money, { value: "5230.29", evidence: "Amount payable: $5,230.29", gap_reason: null }, invoiceV1);
    expect(v.value).toBeNull();
    expect(v.evidence).toBeNull();
    expect(v.gapReason).toMatch(/not found verbatim/);
  });

  it("turns a real quote with a different value into a gap (value not supported)", () => {
    const v = validateField(money, { value: "5320.29", evidence: "Total Due: $5,230.29", gap_reason: null }, invoiceV1);
    expect(v.value).toBeNull();
    expect(v.gapReason).toMatch(/not supported/);
  });

  it("keeps the model's reason when it reports a field as missing", () => {
    const v = validateField(money, { value: null, evidence: null, gap_reason: "No income figure in the report" }, invoiceV1);
    expect(v).toMatchObject({ value: null, gapReason: "No income figure in the report" });
  });

  it("rejects a value with no evidence, and too-short evidence", () => {
    expect(validateField(money, { value: "5230.29", evidence: null, gap_reason: null }, invoiceV1).gapReason).toMatch(/without evidence/);
    expect(validateField(money, { value: "5", evidence: "$5", gap_reason: null }, "$5 $5").gapReason).toMatch(/too short/);
  });

  it("matches a long-form date in the evidence against an ISO value", () => {
    const v = validateField(
      { field: "lease_start", type: "date" },
      { value: "2025-03-01", evidence: "commencing on March 1, 2025", gap_reason: null },
      lease,
    );
    expect(v.value).toBe("2025-03-01");
  });

  it("rejects a date the evidence does not support", () => {
    const v = validateField(date, { value: "2025-10-15", evidence: "Due Date: 2025-10-14", gap_reason: null }, invoiceV1);
    expect(v.gapReason).toMatch(/not supported/);
  });

  it("validates against the given version's text only", () => {
    const invoiceV2 = fixture("invoice-001.v2.txt");
    const item = { value: "2025-10-14", evidence: "Due Date: 2025-10-14", gap_reason: null };
    expect(validateField(date, item, invoiceV1).value).toBe("2025-10-14");
    expect(validateField(date, item, invoiceV2).value).toBeNull();
  });
});

describe("validateExtraction", () => {
  it("returns exactly one entry per expected field, filling missing ones as gaps", () => {
    const out = validateExtraction("invoice", {}, invoiceV1);
    expect(out.map((v) => v.field)).toEqual(EXPECTED_FIELDS.invoice.map((f) => f.field));
    expect(out.every((v) => v.value === null && v.gapReason)).toBe(true);
  });
});

describe("canonicalize", () => {
  it.each([
    ["money", "$2,350.00", "2350.00"],
    ["money", "2350", "2350.00"],
    ["percent", "4.2%", "4.2"],
    ["number", "24", "24"],
    ["date", "March 1, 2025", "2025-03-01"],
    ["date", "2025-09-14", "2025-09-14"],
  ] as const)("%s %s -> %s", (type, raw, expected) => {
    expect(canonicalize(type, raw)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["money", "about five thousand"],
    ["date", "2025-02-30"],
    ["number", "twenty-four"],
  ] as const)("rejects %s %s", (type, raw) => {
    expect(canonicalize(type, raw).ok).toBe(false);
  });
});
