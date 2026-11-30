import { workerBundle } from "@alchemy.run/cloudflare/Workers/Vitest";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const compatibility = { date: "2026-11-01", flags: ["nodejs_compat"] };

export default defineConfig({
  root: import.meta.dirname,
  test: {
    projects: [
      { name: "failure", main: "./sentry-failing-worker.ts" },
      { name: "success", main: "./sentry-worker.ts" },
    ].map(({ name, main }) => ({
      plugins: [
        workerBundle({
          main,
          stack: { name: "sentry-entry-wrapper", stage: name },
          compatibility,
          entryWrapper: "./sentry-wrapper",
        }),
        cloudflareTest({
          main,
          miniflare: {
            compatibilityDate: compatibility.date,
            compatibilityFlags: compatibility.flags,
          },
        }),
      ],
      test: { name, testTimeout: 15_000, include: [`sentry-${name}.pool.ts`] },
    })),
  },
});
