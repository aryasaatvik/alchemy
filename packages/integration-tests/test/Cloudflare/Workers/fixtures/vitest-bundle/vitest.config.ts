import { readFileSync } from "node:fs";
import { workerBundle } from "@alchemy.run/cloudflare/Workers/Vitest";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const compatibility = { date: "2026-11-01", flags: ["nodejs_compat"] };

export default defineConfig({
  root: import.meta.dirname,
  test: {
    // The pool also reports these handled native RPC rejections as unhandled
    // workerd errors. Their callers assert the rejected Promises separately.
    onUnhandledError(error) {
      return !(
        "durableObjectId" in error &&
        (error.message === "native rejection" || error.message === "Effect rejection")
      );
    },
    projects: [
      { name: "failure", main: "./sentry-failing-worker.ts", testFile: "sentry-failure.pool.ts" },
      { name: "success", main: "./sentry-worker.ts", testFile: "sentry-success.pool.ts" },
      { name: "named", main: "./named-worker.ts", testFile: "named-entrypoint.pool.ts" },
      { name: "native", main: "./native-worker.ts", testFile: "native-exports.pool.ts" },
      {
        name: "abort",
        main: "./abort-worker.ts",
        testFile: "client-abort.pool.ts",
        workerCompatibility: {
          ...compatibility,
          flags: [...compatibility.flags, "enable_request_signal"],
        },
      },
    ].map(({ name, main, testFile, workerCompatibility = compatibility }) => ({
      plugins: [
        workerBundle({
          main,
          stack: { name: "sentry-entry-wrapper", stage: name },
          compatibility: workerCompatibility,
          entryWrapper: name === "failure" || name === "success" ? "./sentry-wrapper" : undefined,
        }),
        cloudflareTest({
          main,
          ...(name === "named" && {
            additionalExports: { PreviewRenderer: "WorkerEntrypoint" as const },
          }),
          ...(name === "native" && {
            additionalExports: {
              DashboardAgent: "DurableObject" as const,
              DynamicWorkflowBinding: "WorkerEntrypoint" as const,
              AgentModuleWorkflow: "WorkflowEntrypoint" as const,
            },
          }),
          miniflare: {
            ...(name === "native" && {
              bindings: { NATIVE_FIXTURE: "fixture binding" },
              durableObjects: {
                DASHBOARD_AGENT: { className: "DashboardAgent", useSQLite: true },
              },
              workflows: {
                AGENT_MODULE_WORKFLOWS: {
                  name: "native-workflow",
                  className: "AgentModuleWorkflow",
                },
              },
            }),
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
            compatibilityFlags: workerCompatibility.flags,
          },
        }),
      ],
      test: {
        name,
        testTimeout: 15_000,
        include: [testFile],
      },
    })),
  },
});
