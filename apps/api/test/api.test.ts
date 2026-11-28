import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getPrisma } from "@lomi/db";
import { buildApp } from "../src/app.js";

const db = getPrisma();
const fixture = (name: string) => readFileSync(new URL(`../../../fixtures/documents/${name}`, import.meta.url));

let enqueued: string[] = [];
let enqueueFails = false;
const app = buildApp({
  db,
  enqueue: async (versionId) => {
    if (enqueueFails) throw new Error("redis down");
    enqueued.push(versionId);
  },
});

function form(fields: Record<string, string>, file?: { name: string; bytes: Buffer }) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("file", new Blob([file.bytes], { type: "application/pdf" }), file.name);
  return fd;
}

async function upload(type = "invoice", name = "invoice-001.pdf") {
  return app.inject({ method: "POST", url: "/documents", payload: form({ type }, { name, bytes: fixture(name) }) });
}

/** Simulate a finished extraction so review endpoints can be exercised without the worker. */
async function markExtracted(versionId: string) {
  await db.documentVersion.update({ where: { id: versionId }, data: { status: "extracted", parsedText: "Total Due: $5,230.29" } });
  const run = await db.extractionRun.create({ data: { versionId, attempt: 1, status: "succeeded" } });
  await db.extractedValue.createMany({
    data: [
      { versionId, runId: run.id, field: "total_amount", fieldType: "money", value: "5230.29", evidence: "Total Due: $5,230.29", evidenceStart: 0, evidenceEnd: 20, comparison: "new" },
      { versionId, runId: run.id, field: "due_date", fieldType: "date", value: null, gapReason: "not found", comparison: "new" },
    ],
  });
}

beforeEach(async () => {
  enqueued = [];
  enqueueFails = false;
  await db.$executeRawUnsafe(`TRUNCATE "Review", "ExtractedValue", "ExtractionRun", "DocumentVersion", "Document" CASCADE`);
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("POST /documents", () => {
  it("responds 202 immediately with a queued version and signals the worker", async () => {
    const res = await upload();
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.currentVersion).toMatchObject({ version: 1, status: "queued" });
    expect(enqueued).toEqual([body.version.id]);
  });

  it("still accepts the upload when Redis is down (reconciler will pick it up)", async () => {
    enqueueFails = true;
    const res = await upload();
    expect(res.statusCode).toBe(202);
    expect(await db.documentVersion.count({ where: { status: "queued" } })).toBe(1);
  });

  it("rejects non-PDFs and unknown types", async () => {
    const notPdf = await app.inject({
      method: "POST",
      url: "/documents",
      payload: form({ type: "invoice" }, { name: "x.pdf", bytes: Buffer.from("hello") }),
    });
    expect(notPdf.statusCode).toBe(400);
    const badType = await upload("receipt");
    expect(badType.statusCode).toBe(400);
  });
});

describe("POST /documents/:id/versions", () => {
  it("creates v2, and a double-submit of the same bytes is idempotent", async () => {
    const id = (await upload()).json().id;
    const payload = () => form({}, { name: "invoice-001.v2.pdf", bytes: fixture("invoice-001.v2.pdf") });
    const first = await app.inject({ method: "POST", url: `/documents/${id}/versions`, payload: payload() });
    expect(first.statusCode).toBe(202);
    expect(first.json().currentVersion.version).toBe(2);
    const again = await app.inject({ method: "POST", url: `/documents/${id}/versions`, payload: payload() });
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicateUpload).toBe(true);
    expect(await db.documentVersion.count({ where: { documentId: id } })).toBe(2);
  });
});

describe("reviews and progress", () => {
  it("approve / correct update the value and progress counts; corrections live beside the value", async () => {
    const doc = (await upload()).json();
    await markExtracted(doc.version.id);
    const detail = (await app.inject({ url: `/documents/${doc.id}` })).json();
    const total = detail.values.find((v: { field: string }) => v.field === "total_amount");
    const gap = detail.values.find((v: { field: string }) => v.field === "due_date");
    expect(gap).toMatchObject({ value: null, gapReason: "not found" });

    expect((await app.inject({ url: `/documents/${doc.id}/progress` })).json()).toMatchObject({ pending: 2, gaps: 1 });

    const bad = await app.inject({ method: "POST", url: `/values/${total.id}/review`, payload: { action: "correct", correctedValue: "lots" } });
    expect(bad.statusCode).toBe(400);
    const corr = await app.inject({ method: "POST", url: `/values/${total.id}/review`, payload: { action: "correct", correctedValue: "$5,320.29", note: "typo" } });
    expect(corr.statusCode).toBe(201);
    const ok = await app.inject({ method: "POST", url: `/values/${gap.id}/review`, payload: { action: "approve" } });
    expect(ok.statusCode).toBe(201);

    const after = (await app.inject({ url: `/documents/${doc.id}` })).json();
    const t2 = after.values.find((v: { field: string }) => v.field === "total_amount");
    expect(t2).toMatchObject({ value: "5230.29", effectiveValue: "5320.29", reviewState: "corrected" });
    expect(t2.latestReview).toMatchObject({ action: "correct", note: "typo" });
    expect((await app.inject({ url: `/documents/${doc.id}/progress` })).json()).toMatchObject({
      pending: 0, approved: 1, corrected: 1, carried_over: 0, total: 2,
    });
  });

  it("older versions are read-only", async () => {
    const doc = (await upload()).json();
    await markExtracted(doc.version.id);
    const value = await db.extractedValue.findFirstOrThrow({ where: { versionId: doc.version.id } });
    await app.inject({
      method: "POST",
      url: `/documents/${doc.id}/versions`,
      payload: form({}, { name: "invoice-001.v2.pdf", bytes: fixture("invoice-001.v2.pdf") }),
    });
    const res = await app.inject({ method: "POST", url: `/values/${value.id}/review`, payload: { action: "approve" } });
    expect(res.statusCode).toBe(409);
    // ...but still queryable
    const v1 = (await app.inject({ url: `/documents/${doc.id}?version=1` })).json();
    expect(v1.version).toMatchObject({ version: 1, isCurrent: false });
    expect(v1.values).toHaveLength(2);
  });
});

describe("POST /documents/:id/retry", () => {
  it("re-queues a failed version and refuses otherwise", async () => {
    const doc = (await upload()).json();
    expect((await app.inject({ method: "POST", url: `/documents/${doc.id}/retry` })).statusCode).toBe(409);
    await db.documentVersion.update({ where: { id: doc.version.id }, data: { status: "failed", attempts: 3, error: "boom" } });
    const res = await app.inject({ method: "POST", url: `/documents/${doc.id}/retry` });
    expect(res.statusCode).toBe(202);
    expect(res.json().currentVersion).toMatchObject({ status: "queued", attempts: 0, error: null });
  });
});
