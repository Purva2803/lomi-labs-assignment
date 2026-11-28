import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://lomi:lomi@localhost:5433/lomi_test",
      REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6380/1",
    },
    testTimeout: 20_000,
  },
});
