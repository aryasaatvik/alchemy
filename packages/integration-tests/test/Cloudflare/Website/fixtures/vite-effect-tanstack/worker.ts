import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Workflows from "alchemy/Workflows";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Activity, Workflow } from "effect/workflow";

const Messages = Cloudflare.Queues.Queue("Messages");

class Receipt extends Cloudflare.DurableObject<Receipt>()(
  "Receipt",
  Effect.succeed(
    Effect.gen(function* () {
      const { storage } = yield* Cloudflare.DurableObjectState;
      return {
        record: (message: string) => storage.put("message", message),
        read: () => storage.get<string>("message"),
      };
    }),
  ),
) {}

const Greet = Workflow.make("ViteEffectGreet", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

const GreetLive = Workflows.layer(Greet, ({ id }) =>
  Activity.make({
    name: "greet",
    success: Schema.String,
    execute: Effect.succeed(`hello ${id}`),
  }),
);

export default class ViteEffectWorker extends Cloudflare.Website.Vite<ViteEffectWorker>()(
  "ViteEffectWorker",
  {
    main: import.meta.url,
    rootDir: import.meta.dirname,
    entryWrapper: "./entry-wrapper",
    workersDev: true,
    compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
    dev: { port: 0 },
    memo: {
      include: [
        "vite.config.ts",
        "worker.ts",
        "entry-wrapper.ts",
        "native-api.ts",
        "package.json",
        "src/**",
      ],
      lockfile: true,
    },
  },
  Effect.gen(function* () {
    const messages = yield* Messages;
    const producer = yield* Cloudflare.Queues.WriteQueue(messages);
    const receipts = yield* Receipt;
    const greet = yield* Workflows.RunWorkflow(Greet);
    const framework = yield* Cloudflare.Website.Framework;
    yield* Cloudflare.NativeExport({
      kind: "entrypoint",
      className: "NativeViteApi",
      module: "./native-api.ts",
      exportName: "NativeApi",
    });
    yield* Cloudflare.WorkerEntrypoint<never>()(
      "ViteApi",
      Effect.succeed({
        greet: (name: string) => Effect.succeed(`Named hello, ${name}!`),
      }),
    );
    yield* Cloudflare.WorkerEntrypoint<never>()(
      "vite-alias",
      Effect.succeed({
        greet: (name: string) => Effect.succeed(`Aliased hello, ${name}!`),
      }),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<string>(
      messages,
      { batchSize: 1, maxWaitTime: "1 second" },
      (stream) => Stream.runForEach(stream, ({ body }) => receipts.getByName(body).record(body)),
    );

    return {
      greet: (name: string) => Effect.succeed(`Hello, ${name}!`),
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Request;
        const { pathname, searchParams } = new URL(request.url);
        const id = searchParams.get("id") ?? "";
        if (pathname === "/api/framework-evaluations") {
          const key = Symbol.for("vite-effect-tanstack:framework-evaluations");
          return HttpServerResponse.text(String(Reflect.get(globalThis, key) ?? 0));
        }
        if (pathname === "/api/native") {
          const context = yield* Cloudflare.WorkerExecutionContext;
          const { raw } = yield* context.exports
            .NativeViteApi({
              props: { label: "Native" },
            })
            .pipe(Effect.orDie);
          const greet: (name: string, punctuation: string) => Promise<string> = Reflect.get(
            raw,
            "greet",
          );
          return HttpServerResponse.text(
            yield* Effect.promise(() => Reflect.apply(greet, raw, ["Vite RPC", "!"])),
          );
        }
        if (pathname === "/api/wrapper" || pathname === "/api/named" || pathname === "/api/alias") {
          const context = yield* Cloudflare.WorkerExecutionContext;
          const { raw } = yield* (
            pathname === "/api/wrapper"
              ? context.exports.default()
              : context.exports[pathname === "/api/alias" ? "vite-alias" : "ViteApi"]()
          ).pipe(Effect.orDie);
          const greet: (name: string) => Promise<unknown> = Reflect.get(raw, "greet");
          const message = yield* Effect.promise(() => Reflect.apply(greet, raw, ["Vite RPC"]));
          if (typeof message !== "string") throw new Error("Expected a string RPC result");
          return HttpServerResponse.text(message);
        }
        if (pathname === "/api/enqueue" && request.method === "POST") {
          yield* producer.send(id).pipe(Effect.orDie);
          return HttpServerResponse.empty({ status: 202 });
        }
        if (pathname === "/api/receipt") {
          const receipt = yield* receipts.getByName(id).read();
          return receipt === undefined
            ? HttpServerResponse.empty({ status: 404 })
            : HttpServerResponse.text(receipt);
        }
        if (pathname === "/api/workflow" && request.method === "POST") {
          const run = yield* greet.start({ id });
          return yield* HttpServerResponse.json({
            executionId: run.executionId,
            executionRef: run.executionRef,
          }).pipe(Effect.orDie);
        }
        if (pathname === "/api/workflow") {
          const status = yield* greet.get(id, {
            executionRef: searchParams.get("ref") ?? undefined,
          }).status;
          return yield* HttpServerResponse.json(status).pipe(Effect.orDie);
        }
        if (pathname.startsWith("/api/")) {
          return HttpServerResponse.empty({ status: 404 });
        }
        return HttpServerResponse.fromWeb(yield* framework.fetch(request));
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Queues.WriteQueueBinding,
        Cloudflare.Queues.EventSourceLive,
        GreetLive.pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
      ),
    ),
  ),
) {}
