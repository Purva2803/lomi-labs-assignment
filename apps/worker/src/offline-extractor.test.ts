import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateExtraction } from "@lomi/core";
import { OfflineDemoExtractor } from "./offline-extractor.js";
import { buildPrompt } from "./extractor.js";

const text = (name: string) => readFileSync(new URL(`../../../packages/core/test/fixtures/${name}`, import.meta.url), "utf8");

async function run(type: string, file: string) {
  const t = text(file);
  const { output } = await new OfflineDemoExtractor().extract(type, t, buildPrompt(type, t));
  return Object.fromEntries(validateExtraction(type, output, t).map((v) => [v.field, v]));
}

describe("offline demo extractor (no API key)", () => {
  it("produces values that pass evidence validation on the invoice", async () => {
    const v = await run("invoice", "invoice-001.txt");
    expect(Object.values(v).every((x) => x.gapReason === null)).toBe(true);
    expect(v.total_amount!.value).toBe("5230.29");
    expect(v.vendor_name!.value).toBe("MERIDIAN OFFICE SUPPLIES LLC");
  });

  it("handles the lease, including a long-form date", async () => {
    const v = await run("lease", "lease-excerpt-001.txt");
    expect(v.tenant_name!.value).toBe("Dana Okafor");
    expect(v.lease_start!.value).toBe("2025-03-01");
    expect(v.term_months!.value).toBe("24");
  });

  it("reports a gap with a reason for a field that is not in the document", async () => {
    const v = await run("market_report", "market-report-excerpt-001.txt");
    expect(v.vacancy_rate!.value).toBe("4.2");
    expect(v.median_household_income).toMatchObject({ value: null });
    expect(v.median_household_income!.gapReason).toMatch(/not found/);
  });
});
