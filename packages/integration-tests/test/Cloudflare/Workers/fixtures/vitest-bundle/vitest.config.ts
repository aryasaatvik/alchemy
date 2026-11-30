import { readFileSync } from "node:fs";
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
      { name: "named", main: "./named-worker.ts" },
    ].map(({ name, main }) => ({
      plugins: [
        workerBundle({
          main,
          stack: { name: "sentry-entry-wrapper", stage: name },
          compatibility,
          entryWrapper: name === "named" ? undefined : "./sentry-wrapper",
        }),
        cloudflareTest({
          main,
          ...(name === "named" && {
            additionalExports: { PreviewRenderer: "WorkerEntrypoint" as const },
          }),
          miniflare: {
            ...(name === "named" && {
              durableObjects: {
                TemplatePreview: "TemplatePreview",
                PreviewBrowserPool: "PreviewBrowserPool",
              },
              serviceBindings: { CALLER: "named-caller" },
              workers: [
                {
                  name: "named-caller",
                  modules: true,
                  script: readFileSync(new URL("./named-caller.mjs", import.meta.url), "utf8"),
                  compatibilityDate: compatibility.date,
                  serviceBindings: {
                    RENDERER: {
                      // The pool hosts its main Worker under the project-derived runner name.
                      name: "vitest-plugin-runner-named",
                      entrypoint: "PreviewRenderer",
                      props: { documentHeight: 720 },
                    },
                  },
                },
              ],
            }),
            compatibilityDate: compatibility.date,
            compatibilityFlags: compatibility.flags,
          },
        }),
      ],
      test: {
        name,
        testTimeout: 15_000,
        include: [name === "named" ? "named-entrypoint.pool.ts" : `sentry-${name}.pool.ts`],
      },
    })),
  },
});
