import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareTelemetryCompatibilityError } from "@alchemy.run/cloudflare/Workers/Telemetry";
import {
  workerBundle,
  type WorkerBundlePluginOptions,
} from "@alchemy.run/cloudflare/Workers/Vitest";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { nodeLoaderArgs } from "alchemy/Util/Node";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { createServer } from "vite";

const { test } = Test.make({ providers: Cloudflare.providers(), dev: true });
const main = "./test/Cloudflare/Workers/fixtures/vitest-bundle/worker.ts";
const compatibility = { date: "2026-07-28", flags: ["nodejs_compat"] };
const receiptClass = "ConfiguredReceiptClass";
const define = { __RECEIPT_CLASS__: JSON.stringify(receiptClass) };
const workflowRun = Schema.Struct({
  id: Schema.String,
  status: Schema.Struct({ status: Schema.String, output: Schema.optional(Schema.String) }),
});

test(
  "the Workers Vitest plugin validates the pool date when it derives Telemetry bindings",
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const main = path.join(import.meta.dirname, "fixtures/vitest-bundle/telemetry-worker.ts");
    const load = (date: string, exports?: WorkerBundlePluginOptions["exports"]) =>
      Effect.acquireUseRelease(
        Effect.tryPromise(() =>
          createServer({
            configFile: false,
            plugins: [
              workerBundle({
                main,
                stack: { name: "vitest-bundle-telemetry", stage: "test" },
                compatibility: { ...compatibility, date },
                exports,
              }),
            ],
            server: { middlewareMode: true, watch: null, ws: false },
          }),
        ),
        (server) =>
          Effect.tryPromise({
            try: () => server.environments.ssr.pluginContainer.load(main),
            catch: (error) => error,
          }),
        (server) => Effect.promise(() => server.close()),
      );

    const error = yield* load("2026-06-19").pipe(Effect.flip);
    expect(error).toBeInstanceOf(CloudflareTelemetryCompatibilityError);
    expect(error).toMatchObject({
      worker: "VitestTelemetry",
      date: "2026-06-19",
      minimumDate: "2026-07-28",
    });
    expect(yield* load("2026-07-28")).toBeDefined();
    expect(yield* load("2026-06-19", [])).toBeDefined();
  }),
  { tags: ["provider:cloudflare", "provider:cloudflare:worker", "local"], timeout: 60_000 },
);

test.provider(
  "the Workers Vitest plugin emits a runnable Effect Worker with hosted classes and migrations",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const entry = yield* Effect.acquireUseRelease(
        Effect.tryPromise(() =>
          createServer({
            configFile: false,
            define,
            plugins: [
              workerBundle({
                main,
                stack: { name: "vitest-bundle", stage: "test" },
                compatibility,
                build: { input: { transform: { define } } },
              }),
            ],
            server: { middlewareMode: true, watch: null, ws: false },
          }),
        ),
        (server) =>
          Effect.tryPromise(async () => {
            const loaded = await server.environments.ssr.pluginContainer.load(path.resolve(main));
            const code = typeof loaded === "string" ? loaded : loaded?.code;
            if (code === undefined) throw new Error("Vite did not load the Worker bundle");
            return code;
          }),
        (server) => Effect.promise(() => server.close()),
      );

      expect(entry).not.toMatch(
        /alchemy\/Local\/|import\.meta\.resolve|WorkerAsyncBindings|RpcProviderProxy/,
      );
      const directory = yield* fs.makeTempDirectoryScoped();
      const bundledMain = path.join(directory, "worker.mjs");
      yield* fs.writeFileString(bundledMain, entry);
      const { url } = yield* stack.deploy(
        Cloudflare.Worker("VitestBundleArtifact", {
          main: bundledMain,
          bundle: false,
          compatibility,
          env: {
            Receipt: Cloudflare.DurableObject("Receipt", { className: receiptClass }),
            INLINE_RECEIPT: Cloudflare.DurableObject("InlineReceipt"),
            Greeting: Cloudflare.Workflow<{ name: string }>("Greeting"),
          },
        }),
      );

      const get = (resource: string) =>
        HttpClient.get(new URL(resource, url)).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
        );
      expect(yield* Effect.flatMap(get("/"), (res) => res.text)).toBe("effect fetch");
      expect(yield* Effect.flatMap(get("/receipt"), (res) => res.text)).toBe(
        "effect durable object",
      );

      expect(yield* Effect.flatMap(get("/inline"), (res) => res.text)).toBe(
        "inline durable object",
      );

      const readRun = (resource: string) =>
        Effect.flatMap(get(resource), HttpClientResponse.schemaBodyJson(workflowRun));
      const started = yield* readRun("/workflow");
      const completed = yield* readRun(`/workflow?id=${encodeURIComponent(started.id)}`).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("250 millis"),
          times: 40,
          until: ({ status }) => status.status === "complete",
        }),
      );
      expect(completed.status).toEqual({ status: "complete", output: "Hello, Worker!" });
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.orDie))),
  { tags: ["provider:cloudflare", "provider:cloudflare:worker", "local"], timeout: 60_000 },
);

test(
  "the real Workers Vitest pool handles client aborts, captures bootstrap errors and preserves RPC behavior",
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const config = path.join(import.meta.dirname, "fixtures/vitest-bundle/vitest.config.ts");
    const cli = yield* path.fromFileUrl(
      new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
    );
    const loader = yield* Effect.sync(() => nodeLoaderArgs(config));
    const handle = yield* ChildProcess.make("node", [...loader, cli, "run", "--config", config], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output] = yield* Effect.all(
      [
        handle.exitCode,
        Stream.merge(handle.stdout, handle.stderr).pipe(Stream.decodeText, Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );
    if (code !== 0) return yield* Effect.fail(new Error(output));
    expect(output).toMatch(/Tests\s+9 passed/);
  }),
  { tags: ["provider:cloudflare", "provider:cloudflare:worker", "local"], timeout: 90_000 },
);
