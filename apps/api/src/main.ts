import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_NAME, jobIdFor } from "@lomi/core";
import { getPrisma } from "@lomi/db";
import { buildApp } from "./app.js";

const connection = new Redis(process.env.REDIS_URL ?? "redis://localhost:6380", {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
});
connection.on("error", () => {}); // logged per enqueue; the API must keep serving without Redis
const queue = new Queue(QUEUE_NAME, { connection });

const app = buildApp({
  db: getPrisma(),
  enqueue: async (versionId, attempts) => {
    await queue.add("extract", { versionId }, { jobId: jobIdFor(versionId, attempts), removeOnComplete: true, removeOnFail: true });
  },
});

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    await app.close();
    await queue.close();
    process.exit(0);
  });
}
