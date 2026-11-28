import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import { z } from "zod";
import { canonicalize, isDocumentType, DOCUMENT_TYPES, type FieldType } from "@lomi/core";
import { addVersion, createDocument, type PrismaClient } from "@lomi/db";
import { currentVersion, documentDetail, listDocuments, progressFor } from "./views.js";

export interface AppDeps {
  db: PrismaClient;
  /** Best-effort wake-up signal. If it throws, the worker's reconciler still finds the queued row. */
  enqueue: (versionId: string, attempts: number) => Promise<void>;
}

const MAX_PDF_BYTES = 10 * 1024 * 1024;

const ReviewBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), note: z.string().max(2000).optional() }),
  z.object({
    action: z.literal("correct"),
    correctedValue: z.string().trim().min(1, "correctedValue is required"),
    note: z.string().max(2000).optional(),
  }),
]);

export function buildApp(deps: AppDeps) {
  const { db } = deps;
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  // No CORS: the UI reaches the API same-origin via nginx (prod) or the Vite proxy (dev).
  app.register(multipart, { limits: { fileSize: MAX_PDF_BYTES, files: 1 } });

  const bad = (reply: FastifyReply, code: number, error: string) => reply.code(code).send({ error });

  async function signal(versionId: string, attempts = 0) {
    try {
      await deps.enqueue(versionId, attempts);
    } catch (err) {
      app.log.warn({ versionId, err }, "enqueue failed; reconciler will pick it up");
    }
  }

  /** Read multipart fields + the single PDF file. */
  async function readUpload(req: FastifyRequest) {
    const fields: Record<string, string> = {};
    let file: { name: string; bytes: Buffer } | null = null;
    for await (const part of req.parts()) {
      if (part.type === "file") file = { name: part.filename, bytes: await part.toBuffer() };
      else fields[part.fieldname] = String(part.value);
    }
    if (!file) return { error: "a PDF file is required (multipart field 'file')" } as const;
    if (file.bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return { error: "file is not a PDF" } as const;
    return { fields, file } as const;
  }

  app.get("/health", async () => ({ ok: true }));

  app.get("/documents", async () => listDocuments(db));

  app.post("/documents", async (req, reply) => {
    const up = await readUpload(req);
    if ("error" in up) return bad(reply, 400, up.error!);
    const type = up.fields.type ?? "";
    if (!isDocumentType(type)) return bad(reply, 400, `type must be one of: ${DOCUMENT_TYPES.join(", ")}`);
    const created = await createDocument(db, {
      type,
      title: up.fields.title?.trim() || up.file.name,
      fileName: up.file.name,
      pdf: up.file.bytes,
    });
    await signal(created.versionId);
    // 202: accepted; extraction runs asynchronously. Never waits on the LLM.
    return reply.code(202).send(await documentDetail(db, created.documentId));
  });

  app.post<{ Params: { id: string } }>("/documents/:id/versions", async (req, reply) => {
    const up = await readUpload(req);
    if ("error" in up) return bad(reply, 400, up.error!);
    const created = await addVersion(db, { documentId: req.params.id, fileName: up.file.name, pdf: up.file.bytes });
    if (!created) return bad(reply, 404, "document not found");
    // Queue-behind (DECISIONS #11): if an earlier version is still in flight, the worker's
    // claim refuses this one until that finishes; the signal is harmless either way.
    if (created.created) await signal(created.versionId);
    return reply.code(created.created ? 202 : 200).send({
      ...(await documentDetail(db, req.params.id)),
      duplicateUpload: !created.created,
    });
  });

  app.get<{ Params: { id: string }; Querystring: { version?: string } }>("/documents/:id", async (req, reply) => {
    const v = req.query.version !== undefined ? Number(req.query.version) : undefined;
    if (v !== undefined && !Number.isInteger(v)) return bad(reply, 400, "version must be an integer");
    const detail = await documentDetail(db, req.params.id, v);
    return detail ?? bad(reply, 404, "document or version not found");
  });

  app.get<{ Params: { id: string } }>("/documents/:id/progress", async (req, reply) => {
    const cur = await currentVersion(db, req.params.id);
    if (!cur) return bad(reply, 404, "document not found");
    return { documentId: req.params.id, version: cur.version, status: cur.status, ...(await progressFor(db, cur.id)) };
  });

  app.post<{ Params: { id: string } }>("/documents/:id/retry", async (req, reply) => {
    const cur = await currentVersion(db, req.params.id);
    if (!cur) return bad(reply, 404, "document not found");
    const n = await db.documentVersion.updateMany({
      where: { id: cur.id, status: "failed" },
      data: { status: "queued", attempts: 0, error: null, leaseUntil: null, activeRunId: null },
    });
    if (n.count === 0) return bad(reply, 409, `current version is ${cur.status}; only failed versions can be retried`);
    await signal(cur.id, 0);
    return reply.code(202).send(await documentDetail(db, req.params.id));
  });

  app.get<{ Params: { id: string; version: string } }>("/documents/:id/versions/:version/runs", async (req) => {
    return db.extractionRun.findMany({
      where: { version: { documentId: req.params.id, version: Number(req.params.version) } },
      orderBy: { startedAt: "desc" },
    });
  });

  app.get<{ Params: { id: string; version: string } }>("/documents/:id/versions/:version/pdf", async (req, reply) => {
    const v = await db.documentVersion.findUnique({
      where: { documentId_version: { documentId: req.params.id, version: Number(req.params.version) } },
      select: { pdf: true, fileName: true },
    });
    if (!v) return bad(reply, 404, "version not found");
    return reply.type("application/pdf").header("content-disposition", `inline; filename="${v.fileName}"`).send(Buffer.from(v.pdf));
  });

  app.post<{ Params: { id: string } }>("/values/:id/review", async (req, reply) => {
    const parsed = ReviewBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, 400, parsed.error.issues.map((i) => i.message).join("; "));
    const body = parsed.data;

    const result = await db.$transaction(async (tx) => {
      // Lock the value so reviewState always mirrors the latest review.
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ExtractedValue" WHERE id = ${req.params.id} FOR UPDATE`;
      if (!locked.length) return { code: 404, error: "value not found" } as const;
      const value = await tx.extractedValue.findUniqueOrThrow({
        where: { id: req.params.id },
        include: { version: { select: { id: true, documentId: true, version: true, status: true } } },
      });
      const latest = await tx.documentVersion.findFirst({
        where: { documentId: value.version.documentId },
        orderBy: { version: "desc" },
        select: { id: true, version: true },
      });
      if (latest?.id !== value.version.id) {
        return { code: 409, error: `version ${value.version.version} is not current (v${latest?.version} is); history is read-only` } as const;
      }
      let correctedValue: string | null = null;
      if (body.action === "correct") {
        const c = canonicalize(value.fieldType as FieldType, body.correctedValue);
        if (!c.ok) return { code: 400, error: c.reason } as const;
        correctedValue = c.value;
      }
      const review = await tx.review.create({
        data: { valueId: value.id, action: body.action, correctedValue, note: body.note?.trim() || null },
      });
      await tx.extractedValue.update({
        where: { id: value.id },
        data: { reviewState: body.action === "approve" ? "approved" : "corrected", carriedOver: false },
      });
      return { review, documentId: value.version.documentId } as const;
    });
    if ("error" in result) return bad(reply, result.code ?? 500, result.error ?? "unknown error");
    return reply.code(201).send(result.review);
  });

  return app;
}
