import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { dedupe: ["zod"] },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
