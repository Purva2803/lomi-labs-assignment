import { z } from "zod";
import { fieldsFor, type FieldDef, type FieldType } from "./fields.js";
import { findNormalized, normalize } from "./normalize.js";
import { canonicalize, isSupportedBy } from "./values.js";

/** What the LLM returns for one field. All keys required (strict structured output). */
export const LlmFieldSchema = z.object({
  value: z.string().nullable(),
  evidence: z.string().nullable(),
  gap_reason: z.string().nullable(),
});
export type LlmField = z.infer<typeof LlmFieldSchema>;

/**
 * Per-document-type output schema: an object keyed by field name, so every
 * expected field appears exactly once — no missing or duplicated fields.
 */
export function extractionSchemaFor(type: string) {
  const shape: Record<string, typeof LlmFieldSchema> = {};
  for (const f of fieldsFor(type)) shape[f.field] = LlmFieldSchema;
  return z.object(shape);
}
export type LlmExtraction = Record<string, LlmField>;

const FORMAT_HINT: Record<FieldType, string> = {
  string: "the text exactly as written in the document",
  date: "ISO date YYYY-MM-DD",
  money: "plain decimal number without currency symbol or thousands separators, e.g. 1234.50",
  number: "plain number, e.g. 24",
  percent: "plain number without the % sign, e.g. 4.2",
};

export const SYSTEM_PROMPT = `You extract specific fields from a business document for a human reviewer.

Rules:
- For each field, return the value, plus "evidence": the shortest passage from the document that contains the value, typically the label and the value (e.g. "Total Due: $1,234.00").
- Evidence MUST be copied character-for-character from the document text. Do not paraphrase, reformat, correct typos, or join text from different places.
- Only extract a value that is explicitly stated. Never compute, infer, or guess a value.
- If a field is not present in the document, return value null, evidence null, and a short gap_reason explaining what is missing.
- When a field is found, gap_reason must be null.`;

export function buildUserPrompt(type: string, text: string): string {
  const lines = fieldsFor(type).map((f) => `- ${f.field} (${f.type}): format value as ${FORMAT_HINT[f.type]}`);
  return `Document type: ${type}

Fields to extract:
${lines.join("\n")}

Document text:
<document>
${text}
</document>`;
}

/** A value ready to be persisted: either verified (value + evidence) or a gap. */
export interface ValidatedValue {
  field: string;
  fieldType: FieldType;
  value: string | null;
  evidence: string | null;
  evidenceStart: number | null;
  evidenceEnd: number | null;
  gapReason: string | null;
}

export const MIN_EVIDENCE_LENGTH = 3;

function gap(def: FieldDef, reason: string): ValidatedValue {
  return {
    field: def.field,
    fieldType: def.type,
    value: null,
    evidence: null,
    evidenceStart: null,
    evidenceEnd: null,
    gapReason: reason,
  };
}

/** Validate one LLM field against THIS version's parsed text. Never trusts the model. */
export function validateField(def: FieldDef, item: LlmField | undefined, documentText: string): ValidatedValue {
  if (!item) return gap(def, "field missing from model output");
  if (item.value === null || normalize(item.value) === "") {
    return gap(def, item.gap_reason?.trim() || "model did not find this field");
  }
  if (!item.evidence || normalize(item.evidence) === "") {
    return gap(def, "model returned a value without evidence");
  }
  if (normalize(item.evidence).length < MIN_EVIDENCE_LENGTH) {
    return gap(def, "evidence quote too short to verify");
  }
  const span = findNormalized(documentText, item.evidence);
  if (!span) return gap(def, "evidence quote not found verbatim in document text");

  const canon = canonicalize(def.type, item.value);
  if (!canon.ok) return gap(def, canon.reason);
  if (!isSupportedBy(def.type, canon.value, item.evidence)) {
    return gap(def, `value "${item.value}" is not supported by its evidence quote`);
  }
  return {
    field: def.field,
    fieldType: def.type,
    value: canon.value,
    evidence: documentText.slice(span.start, span.end),
    evidenceStart: span.start,
    evidenceEnd: span.end,
    gapReason: null,
  };
}

export function validateExtraction(type: string, output: LlmExtraction, documentText: string): ValidatedValue[] {
  return fieldsFor(type).map((def) => validateField(def, output[def.field], documentText));
}
