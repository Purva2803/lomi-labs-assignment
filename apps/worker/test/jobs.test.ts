import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, QUEUE_NAME, jobIdFor } from "@lomi/core";
import { ExtractionError } from "../src/errors.js";
import { claimVersion, finalize, processVersion, reconcile } from "../src/jobs.js";
import { db, expireLease, makeDeps, resetDb, seedInvoice, uploadV2 } from "./helpers.js";

beforeEach(resetDb);
afterAll(() => db.$disconnect());

const status = async (id: string) => (await db.documentVersion.findUniqueOrThrow({ where: { id } })).status;
const valueCount = (versionId: string) => db.extractedValue.count({ where: { versionId } });

describe("extraction happy path", () => {
  it("extracts, validates evidence, and stores prompt + raw response", async () => {
    const { deps } = makeDeps();
    const { versionId } = await seedInvoice();
    expect(await processVersion(deps, versionId)).toBe("extracted");

    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId }, include: { values: true, runs: true } });
    expect(v.status).toBe("extracted");
    expect(v.parsedText).toContain("Total Due: $5,230.29");
    expect(v.values).toHaveLength(5);
    expect(v.values.every((x) => x.value !== null && x.reviewState === "pending" && x.comparison === "new")).toBe(true);
    expect(v.runs[0]).toMatchObject({ status: "succeeded", model: "fake" });
    expect(v.runs[0]!.prompt).toContain("invoice_number");
    expect(v.runs[0]!.rawResponse).toBeTruthy();
  });
});

describe("duplicate prevention", () => {
  it("re-processing an extracted version is a no-op", async () => {
    const { deps, extractor } = makeDeps();
    const { versionId } = await seedInvoice();
    await processVersion(deps, versionId);
    expect(await processVersion(deps, versionId)).toBe("not-claimed");
    expect(extractor.calls).toBe(1);
    expect(await valueCount(versionId)).toBe(5);
  });

  it("concurrent claims: exactly one wins", async () => {
    const { versionId } = await seedInvoice();
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimVersion(db, versionId)));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("a zombie worker (lease expired, re-claimed) cannot write its result", async () => {
    const { versionId } = await seedInvoice();
    const zombie = (await claimVersion(db, versionId))!;
    await expireLease(versionId);
    const fresh = (await claimVersion(db, versionId))!;
    expect(fresh.runId).not.toBe(zombie.runId);

    const values = [
      { field: "invoice_number", fieldType: "string" as const, value: "X", evidence: "X", evidenceStart: 0, evidenceEnd: 1, gapReason: null },
    ];
    const input = { type: "invoice", text: "X", values, rawResponse: "{}" };
    expect(await finalize(db, zombie, input)).toBe("fenced");
    expect(await finalize(db, fresh, input)).toBe("extracted");
    expect(await finalize(db, zombie, input)).toBe("fenced");
    expect(await valueCount(versionId)).toBe(1);
    const runs = await db.extractionRun.findMany({ where: { versionId } });
    expect(runs.find((r) => r.id === zombie.runId)!.status).toBe("fenced");
    expect(runs.find((r) => r.id === fresh.runId)!.status).toBe("succeeded");
  });
});

describe("failures are states", () => {
  it("retryable errors retry up to MAX_ATTEMPTS, then the version is visibly failed", async () => {
    const { deps, extractor, enqueued } = makeDeps();
    extractor.failures = Array.from({ length: MAX_ATTEMPTS }, () => new ExtractionError("OpenAI 503", true));
    const { versionId } = await seedInvoice();

    expect(await processVersion(deps, versionId)).toBe("retrying");
    expect(await status(versionId)).toBe("queued");
    expect(enqueued.at(-1)).toEqual({ versionId, attempts: 1 });
    expect(await processVersion(deps, versionId)).toBe("retrying");
    expect(await processVersion(deps, versionId)).toBe("failed");

    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(v).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, error: "OpenAI 503" });
    expect(await valueCount(versionId)).toBe(0);

    // Manual retry (what POST /documents/:id/retry does) then success.
    await db.documentVersion.update({ where: { id: versionId }, data: { status: "queued", attempts: 0, error: null } });
    expect(await processVersion(deps, versionId)).toBe("extracted");
    expect(await valueCount(versionId)).toBe(5);
  });

  it("non-retryable errors fail immediately", async () => {
    const { deps, extractor } = makeDeps();
    extractor.failures = [new ExtractionError("OPENAI_API_KEY is not set", false)];
    const { versionId } = await seedInvoice();
    expect(await processVersion(deps, versionId)).toBe("failed");
    expect(await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } })).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("an unparseable PDF fails without retrying", async () => {
    const { deps } = makeDeps();
    const doc = await db.document.create({
      data: { type: "invoice", title: "junk", versions: { create: { version: 1, fileName: "x.pdf", pdf: Buffer.from("%PDF-garbage"), sha256: "x" } } },
      include: { versions: true },
    });
    expect(await processVersion(deps, doc.versions[0]!.id)).toBe("failed");
  });
});

describe("crash & Redis-flush recovery (reconciler)", () => {
  it("a crashed mid-extraction version is re-enqueued and completes", async () => {
    const { deps, enqueued } = makeDeps();
    const { versionId } = await seedInvoice();
    await claimVersion(db, versionId); // worker "dies" right after claiming
    expect(await reconcile(deps)).toEqual({ failed: 0, enqueued: 0 }); // lease still valid
    await expireLease(versionId);
    expect(await reconcile(deps)).toEqual({ failed: 0, enqueued: 1 });
    expect(enqueued).toEqual([{ versionId, attempts: 1 }]);
    expect(await processVersion(deps, versionId)).toBe("extracted");
    const runs = await db.extractionRun.findMany({ where: { versionId }, orderBy: { attempt: "asc" } });
    expect(runs.map((r) => r.status)).toEqual(["failed", "succeeded"]);
  });

  it("a crashed version with no attempts left becomes failed, not stuck", async () => {
    const { deps } = makeDeps();
    const { versionId } = await seedInvoice();
    await db.documentVersion.update({ where: { id: versionId }, data: { attempts: MAX_ATTEMPTS - 1 } });
    await claimVersion(db, versionId);
    await expireLease(versionId);
    expect((await reconcile(deps)).failed).toBe(1);
    expect(await status(versionId)).toBe("failed");
  });

  it("after FLUSHALL, the reconciler rebuilds the queue from Postgres", async () => {
    const redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    const queue = new Queue(QUEUE_NAME, { connection: redis });
    try {
      const { deps } = makeDeps();
      deps.enqueue = async (versionId, attempts) => {
        await queue.add("extract", { versionId }, { jobId: jobIdFor(versionId, attempts) });
      };
      const { versionId } = await seedInvoice();
      await deps.enqueue(versionId, 0);
      await redis.flushdb();
      expect(await queue.getJob(jobIdFor(versionId, 0))).toBeUndefined();

      await reconcile(deps);
      expect(await queue.getJob(jobIdFor(versionId, 0))).toBeDefined();
      // Duplicate enqueues collapse onto the same job id.
      await reconcile(deps);
      expect(await queue.getJobCounts("wait")).toMatchObject({ wait: 1 });
    } finally {
      await redis.flushdb();
      await queue.close();
      await redis.quit();
    }
  });
});

describe("re-extraction: queue-behind and carry-over", () => {
  it("carries over unchanged reviews and sends exactly the changed fields back to pending", async () => {
    const { deps, enqueued } = makeDeps();
    const { documentId, versionId: v1 } = await seedInvoice();
    await processVersion(deps, v1);

    // Reviewer approves everything; corrects vendor_name.
    const v1Values = await db.extractedValue.findMany({ where: { versionId: v1 } });
    for (const v of v1Values) {
      const correct = v.field === "vendor_name";
      await db.review.create({
        data: { valueId: v.id, action: correct ? "correct" : "approve", correctedValue: correct ? "Meridian Office Supplies LLC" : null },
      });
      await db.extractedValue.update({ where: { id: v.id }, data: { reviewState: correct ? "corrected" : "approved" } });
    }

    const { versionId: v2 } = await uploadV2(documentId);
    // v2 is mid-extraction when v3 arrives: v3 must wait (queue-behind).
    const v2Claim = (await claimVersion(db, v2))!;
    const v3 = await db.documentVersion.create({
      data: { documentId, version: 3, fileName: "v3.pdf", pdf: Buffer.from("%PDF-x"), sha256: "v3" },
    });
    expect(await claimVersion(db, v3.id)).toBeNull();

    // Let v2 finish via the normal path (release our manual claim first).
    await db.documentVersion.update({ where: { id: v2 }, data: { status: "queued", activeRunId: null, attempts: 0 } });
    void v2Claim;
    expect(await processVersion(deps, v2)).toBe("extracted");
    expect(enqueued.at(-1)).toEqual({ versionId: v3.id, attempts: 0 }); // hand-off to v3

    const values = await db.extractedValue.findMany({ where: { versionId: v2 }, include: { reviews: true } });
    const byField = Object.fromEntries(values.map((v) => [v.field, v]));
    expect(values.filter((v) => v.reviewState === "pending").map((v) => v.field).sort()).toEqual(["due_date", "total_amount"]);
    for (const f of ["invoice_number", "issue_date", "vendor_name"]) {
      expect(byField[f]).toMatchObject({ carriedOver: true, comparison: "unchanged" });
      expect(byField[f]!.reviews[0]!.carriedFromReviewId).toBeTruthy();
    }
    expect(byField.vendor_name).toMatchObject({ reviewState: "corrected" });
    expect(byField.vendor_name!.reviews[0]!.correctedValue).toBe("Meridian Office Supplies LLC");
    expect(byField.due_date).toMatchObject({ comparison: "changed", carriedOver: false });
    expect(byField.due_date!.previousValueId).toBe(v1Values.find((v) => v.field === "due_date")!.id);

    // History intact.
    expect(await db.review.count({ where: { value: { versionId: v1 } } })).toBe(5);
    expect(await valueCount(v1)).toBe(5);
  });
});
