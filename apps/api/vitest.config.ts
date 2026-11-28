import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      NODE_ENV: "test",
      DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://lomi:lomi@localhost:5433/lomi_test",
    },
    testTimeout: 20_000,
  },
});
