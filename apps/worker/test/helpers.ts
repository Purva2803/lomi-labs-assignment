import { readFileSync } from "node:fs";
import type { LlmExtraction } from "@lomi/core";
import { createDocument, getPrisma, addVersion } from "@lomi/db";
import { ExtractionError } from "../src/errors.js";
import type { Extractor } from "../src/extractor.js";
import type { Deps } from "../src/jobs.js";
import { parsePdf } from "../src/pdf.js";

export const db = getPrisma();
export const pdf = (name: string) => readFileSync(new URL(`../../../fixtures/documents/${name}`, import.meta.url));

export async function resetDb() {
  await db.$executeRawUnsafe(
    `TRUNCATE "Review", "ExtractedValue", "ExtractionRun", "DocumentVersion", "Document" CASCADE`,
  );
}

const v1: LlmExtraction = {
  invoice_number: { value: "INV-2025-0847", evidence: "Invoice Number: INV-2025-0847", gap_reason: null },
  issue_date: { value: "2025-09-14", evidence: "Issue Date: 2025-09-14", gap_reason: null },
  due_date: { value: "2025-10-14", evidence: "Due Date: 2025-10-14", gap_reason: null },
  vendor_name: { value: "MERIDIAN OFFICE SUPPLIES LLC", evidence: "MERIDIAN OFFICE SUPPLIES LLC", gap_reason: null },
  total_amount: { value: "5230.29", evidence: "Total Due: $5,230.29", gap_reason: null },
};
const v2: LlmExtraction = {
  ...v1,
  due_date: { value: "2025-11-13", evidence: "Due Date: 2025-11-13", gap_reason: null },
  total_amount: { value: "6126.45", evidence: "Total Due: $6,126.45", gap_reason: null },
};

/** Deterministic stand-in for the LLM: answers based on which invoice text it sees. */
export class FakeExtractor implements Extractor {
  readonly model = "fake";
  calls = 0;
  /** Errors to throw on the next calls, in order. */
  failures: ExtractionError[] = [];
  /** Optional gate to hold a call "mid-extraction". */
  gate: Promise<void> | null = null;

  async extract(_type: string, text: string) {
    this.calls++;
    if (this.gate) await this.gate;
    const f = this.failures.shift();
    if (f) throw f;
    const output = text.includes("2025-11-13") ? v2 : v1;
    return { output, rawResponse: JSON.stringify(output) };
  }
}

export function makeDeps(extractor = new FakeExtractor()) {
  const enqueued: { versionId: string; attempts: number }[] = [];
  const deps: Deps = {
    db,
    extractor,
    parsePdf,
    enqueue: async (versionId, attempts) => {
      enqueued.push({ versionId, attempts });
    },
  };
  return { deps, extractor, enqueued };
}

export async function seedInvoice() {
  return createDocument(db, { type: "invoice", title: "Invoice", fileName: "invoice-001.pdf", pdf: pdf("invoice-001.pdf") });
}

export async function uploadV2(documentId: string) {
  return (await addVersion(db, { documentId, fileName: "invoice-001.v2.pdf", pdf: pdf("invoice-001.v2.pdf") }))!;
}

export async function expireLease(versionId: string) {
  await db.$executeRaw`UPDATE "DocumentVersion" SET "leaseUntil" = now() - interval '1 second' WHERE id = ${versionId}`;
}
