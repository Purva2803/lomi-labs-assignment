/**
 * Field definitions per document type. Mirrors fixtures/expected-fields.json
 * (a test asserts they stay in sync). Kept as code so `core` has no I/O.
 */
export type FieldType = "string" | "date" | "money" | "number" | "percent";

export interface FieldDef {
  field: string;
  type: FieldType;
}

export const DOCUMENT_TYPES = ["invoice", "lease", "market_report"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const EXPECTED_FIELDS: Record<DocumentType, FieldDef[]> = {
  invoice: [
    { field: "invoice_number", type: "string" },
    { field: "issue_date", type: "date" },
    { field: "due_date", type: "date" },
    { field: "vendor_name", type: "string" },
    { field: "total_amount", type: "money" },
  ],
  lease: [
    { field: "tenant_name", type: "string" },
    { field: "monthly_rent", type: "money" },
    { field: "security_deposit", type: "money" },
    { field: "lease_start", type: "date" },
    { field: "term_months", type: "number" },
  ],
  market_report: [
    { field: "report_quarter", type: "string" },
    { field: "market_area", type: "string" },
    { field: "vacancy_rate", type: "percent" },
    { field: "average_rent_1br", type: "money" },
    { field: "year_over_year_rent_growth", type: "percent" },
    { field: "median_household_income", type: "money" },
  ],
};

export function isDocumentType(t: string): t is DocumentType {
  return (DOCUMENT_TYPES as readonly string[]).includes(t);
}

export function fieldsFor(type: string): FieldDef[] {
  if (!isDocumentType(type)) throw new Error(`Unknown document type: ${type}`);
  return EXPECTED_FIELDS[type];
}
