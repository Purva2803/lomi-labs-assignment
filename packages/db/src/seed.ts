/**
 * Seed version 1 of each fixture document (idempotent). Versions are inserted as
 * `queued`; the worker's reconciler picks them up on boot — no Redis needed here.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDocument, getPrisma } from "./index.js";

interface ManifestEntry {
  id: string;
  type: string;
  title: string;
  versions: { version: number; file: string }[];
}

async function main() {
  const dir = resolve(process.env.FIXTURES_DIR ?? join(import.meta.dirname, "../../../fixtures"));
  const manifest = JSON.parse(readFileSync(join(dir, "documents.json"), "utf8")) as ManifestEntry[];
  const db = getPrisma();
  for (const doc of manifest) {
    if (await db.document.findUnique({ where: { id: doc.id } })) {
      console.log(`seed: ${doc.id} already present`);
      continue;
    }
    const v1 = doc.versions.find((v) => v.version === 1);
    if (!v1) continue;
    const pdf = readFileSync(join(dir, v1.file));
    await createDocument(db, { id: doc.id, type: doc.type, title: doc.title, fileName: v1.file.split("/").pop()!, pdf });
    console.log(`seed: created ${doc.id} v1`);
  }
  await db.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
