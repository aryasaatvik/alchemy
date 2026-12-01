import { expect } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as path from "pathe";
import { cloneFixture } from "../Utils/Fixture.ts";

const cloneViteEffectFixture = () =>
  cloneFixture(path.resolve(import.meta.dirname, "fixtures/vite-effect-tanstack"), {
    prefix: "alchemy-vite-effect-",
    tempRoot: path.resolve(import.meta.dirname, "../../../.tmp"),
  });

export const loadViteEffectWorker = Effect.gen(function* () {
  const rootDir = yield* cloneViteEffectFixture();
  const { default: Worker }: typeof import("./fixtures/vite-effect-tanstack/worker.ts") =
    yield* Effect.promise(() => import(path.join(rootDir, "worker.ts")));
  return Worker;
});

export const loadFailingViteEffectWorker = Effect.gen(function* () {
  const rootDir = yield* cloneViteEffectFixture();
  const { default: Worker }: typeof import("./fixtures/vite-effect-tanstack/failing-worker.ts") =
    yield* Effect.promise(() => import(path.join(rootDir, "failing-worker.ts")));
  return Worker;
});

export const exerciseLazyFramework = Effect.fn(function* (url: string) {
  const counts = new URL("/api/framework-evaluations", url);
  const before = yield* HttpClient.get(counts);
  expect([before.status, yield* before.text]).toEqual([200, "0"]);

  for (let i = 0; i < 3; i++) {
    const page = yield* HttpClient.get(new URL("/", url));
    const html = yield* page.text;
    expect([page.status, html]).toEqual([
      200,
      expect.stringContaining("<main>vite-effect-tanstack-ssr</main>"),
    ]);
  }
  const after = yield* HttpClient.get(counts);
  expect([after.status, yield* after.text]).toEqual([200, "1"]);
});

const workflowReceipt = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    executionId: Schema.String,
    executionRef: Schema.optional(Schema.String),
  }),
);

export const exerciseViteEffectWorker = Effect.fn(function* (url: string) {
  const base = url.replace(/\/$/, "");
  const client = yield* HttpClient.HttpClient;
  const ready = Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("4 seconds")]);
  const readText = (url: string) =>
    client.get(url).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
    );

  const html = yield* readText(base).pipe(Effect.retry({ schedule: ready, times: 10 }));
  expect(html).toContain("<main>vite-effect-tanstack-ssr</main>");

  // Use fresh execution and receipt keys within the test-owned resources.
  const id = crypto.randomUUID();
  const enqueued = yield* client.post(`${base}/api/enqueue?id=${id}`);
  expect(enqueued.status).toBe(202);
  const receipt = yield* readText(`${base}/api/receipt?id=${id}`).pipe(
    Effect.retry({ schedule: ready, times: 10 }),
  );
  expect(receipt).toBe(id);

  const start = yield* client
    .post(`${base}/api/workflow?id=${id}`)
    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(workflowReceipt));
  const query = new URLSearchParams({ id: start.executionId });
  if (start.executionRef !== undefined) query.set("ref", start.executionRef);
  const status = yield* readText(`${base}/api/workflow?${query}`).pipe(
    Effect.map((text) => JSON.parse(text)),
    Effect.repeat({
      schedule: Schedule.spaced("2 seconds"),
      times: 10,
      until: (status) => status._tag !== "Running" && status._tag !== "NotStarted",
    }),
  );
  expect(status).toEqual({ _tag: "Completed", result: `hello ${id}` });
});
