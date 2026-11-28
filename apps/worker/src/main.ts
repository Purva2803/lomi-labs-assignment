import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { QUEUE_NAME, RECONCILE_INTERVAL_MS, jobIdFor } from "@lomi/core";
import { getPrisma } from "@lomi/db";
import { OpenAIExtractor } from "./extractor.js";
import { OfflineDemoExtractor } from "./offline-extractor.js";
import { parsePdf } from "./pdf.js";
import { processVersion, reconcile, type Deps } from "./jobs.js";

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), svc: "worker", msg, ...extra }));

const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6380";
const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue(QUEUE_NAME, { connection });

// The key is not a hard dependency: without it, fall back to the clearly-labelled
// offline demo extractor so the app is fully usable (DECISIONS #8a).
const extractor = process.env.OPENAI_API_KEY
  ? new OpenAIExtractor(process.env.OPENAI_API_KEY, process.env.OPENAI_MODEL ?? "gpt-4.1-mini")
  : new OfflineDemoExtractor();

const deps: Deps = {
  db: getPrisma(),
  extractor,
  parsePdf,
  log,
  enqueue: async (versionId, attempts, delayMs) => {
    await queue.add(
      "extract",
      { versionId },
      { jobId: jobIdFor(versionId, attempts), delay: delayMs, removeOnComplete: true, removeOnFail: true },
    );
  },
};

const worker = new Worker<{ versionId: string }>(
  QUEUE_NAME,
  async (job) => processVersion(deps, job.data.versionId),
  { connection, concurrency: 4 },
);
worker.on("error", (err) => log("bullmq error", { error: String(err) }));

async function runReconcile() {
  try {
    const r = await reconcile(deps);
    if (r.failed || r.enqueued) log("reconciled", r);
  } catch (err) {
    log("reconcile failed", { error: String(err) });
  }
}

await runReconcile();
const timer = setInterval(runReconcile, RECONCILE_INTERVAL_MS);
log("worker started", { model: deps.extractor.model, hasKey: Boolean(process.env.OPENAI_API_KEY) });

async function shutdown(signal: string) {
  log("shutting down", { signal });
  clearInterval(timer);
  // In-flight runs keep their lease; if we die before finishing, it expires and is reclaimed.
  await worker.close();
  await queue.close();
  await deps.db.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
