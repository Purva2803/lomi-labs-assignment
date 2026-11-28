import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";

export * from "@prisma/client";

let client: PrismaClient | undefined;
export function getPrisma(): PrismaClient {
  client ??= new PrismaClient();
  return client;
}

export function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export type CreatedVersion = {
  documentId: string;
  versionId: string;
  version: number;
  /** false when the upload matched the latest version's sha256 (double-submit) */
  created: boolean;
};

/**
 * Create a document together with its first version (status `queued`).
 * Enqueueing is the caller's job and is best-effort: the reconciler re-enqueues
 * anything `queued` in Postgres, so a lost enqueue only delays work.
 */
export async function createDocument(
  db: PrismaClient,
  input: { id?: string; type: string; title: string; fileName: string; pdf: Uint8Array },
): Promise<CreatedVersion> {
  const doc = await db.document.create({
    data: {
      id: input.id,
      type: input.type,
      title: input.title,
      versions: {
        create: { version: 1, fileName: input.fileName, pdf: Buffer.from(input.pdf), sha256: sha256(input.pdf) },
      },
    },
    include: { versions: true },
  });
  return { documentId: doc.id, versionId: doc.versions[0]!.id, version: 1, created: true };
}

/**
 * Append a new version. Idempotent for double-submits (same bytes as the latest
 * version → returns it). Concurrent uploads race on @@unique(documentId, version);
 * the loser retries with the next number.
 */
export async function addVersion(
  db: PrismaClient,
  input: { documentId: string; fileName: string; pdf: Uint8Array },
): Promise<CreatedVersion | null> {
  const hash = sha256(input.pdf);
  for (let attempt = 0; attempt < 5; attempt++) {
    const latest = await db.documentVersion.findFirst({
      where: { documentId: input.documentId },
      orderBy: { version: "desc" },
      select: { id: true, version: true, sha256: true },
    });
    if (!latest) return null;
    if (latest.sha256 === hash) {
      return { documentId: input.documentId, versionId: latest.id, version: latest.version, created: false };
    }
    try {
      const v = await db.documentVersion.create({
        data: {
          documentId: input.documentId,
          version: latest.version + 1,
          fileName: input.fileName,
          pdf: Buffer.from(input.pdf),
          sha256: hash,
        },
      });
      return { documentId: input.documentId, versionId: v.id, version: v.version, created: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  throw new Error("could not allocate a version number after 5 attempts");
}
