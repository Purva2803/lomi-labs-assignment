/**
 * Offline demo extractor — used ONLY when no OPENAI_API_KEY is configured, so the
 * app is fully clickable without a key (DECISIONS #8a). It is NOT an LLM: simple
 * label patterns tuned to the fixture document types. Its output goes through the
 * exact same evidence validation and carry-over as the LLM's, and every run is
 * recorded with model = "offline-demo" so it is never mistaken for real extraction.
 */
import { fieldsFor, type LlmExtraction } from "@lomi/core";
import type { ExtractionResult, Extractor } from "./extractor.js";

type Rule = { re: RegExp; value?: (m: RegExpMatchArray) => string };

const money = (m: RegExpMatchArray) => m[1]!.replace(/,/g, "");

const RULES: Record<string, Rule[]> = {
  // invoice
  invoice_number: [{ re: /Invoice\s+(?:Number|No\.?|#):?\s*([A-Z0-9][A-Z0-9-]+)/i }],
  issue_date: [{ re: /(?:Issue|Invoice)\s+Date:?\s*(\d{4}-\d{2}-\d{2})/i }],
  due_date: [{ re: /Due\s+Date:?\s*(\d{4}-\d{2}-\d{2})/i }],
  vendor_name: [{ re: /^\s*([A-Z][A-Z0-9 &.,'-]+(?:LLC|INC\.?|LTD\.?|CORP\.?|CO\.?))\s*$/m }],
  total_amount: [{ re: /Total\s+Due:?\s*\$([\d,]+\.\d{2})/i, value: money }],
  // lease
  tenant_name: [{ re: /and\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\s+\("Tenant"\)/ }],
  monthly_rent: [{ re: /monthly\s+rent\s+of\s+\$([\d,]+\.\d{2})/i, value: money }],
  security_deposit: [{ re: /sum\s+of\s+\$([\d,]+\.\d{2})\s+as\s+a\s+security\s+deposit/i, value: money }],
  lease_start: [{ re: /commencing\s+on\s+([A-Z][a-z]+\s+\d{1,2},\s+\d{4})/ }],
  term_months: [{ re: /\((\d+)\)\s+months/ }],
  // market report
  report_quarter: [{ re: /Reporting\s+Period:?\s*(Q[1-4]\s+\d{4})/i }],
  market_area: [{ re: /Market\s+Area:?\s*([^\n]+?)\s*$/im }],
  vacancy_rate: [{ re: /vacancy\s+rate\s+(?:declined|rose|increased|fell|was)\s+to\s+([\d.]+)%/i }],
  average_rent_1br: [{ re: /one-bedroom\s+unit\s+reached\s+\$([\d,]+)/i, value: money }],
  year_over_year_rent_growth: [{ re: /year-over-year\s+increase\s+of\s+([\d.]+)%/i }],
  median_household_income: [{ re: /median\s+household\s+income[^$]{0,40}\$([\d,]+)/i, value: money }],
};

export class OfflineDemoExtractor implements Extractor {
  readonly model = "offline-demo";

  async extract(type: string, text: string, _prompt?: { system: string; user: string }): Promise<ExtractionResult> {
    const output: LlmExtraction = {};
    for (const { field } of fieldsFor(type)) {
      let found: RegExpMatchArray | null = null;
      let rule: Rule | undefined;
      for (const r of RULES[field] ?? []) {
        found = text.match(r.re);
        if (found) {
          rule = r;
          break;
        }
      }
      output[field] = found
        ? { value: (rule!.value ?? ((m) => m[1]!.trim()))(found), evidence: found[0].trim(), gap_reason: null }
        : { value: null, evidence: null, gap_reason: "not found by the offline demo extractor (no OPENAI_API_KEY set)" };
    }
    return { output, rawResponse: JSON.stringify({ extractor: this.model, output }) };
  }
}
