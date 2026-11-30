import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

class Receipt extends Cloudflare.DurableObject<
  Receipt,
  { read: () => Effect.Effect<string, never, RuntimeContext> }
>()("Receipt", { className: "ReceiptClass" }) {}

const ReceiptLive = Receipt.make(
  Effect.gen(function* () {
    const migrations = yield* Cloudflare.SqlMigrations(
      "./test/Cloudflare/Workers/fixtures/vitest-bundle/migrations",
    );
    return Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState;
      yield* migrations.apply().pipe(Effect.orDie);
      return {
        read: () =>
          state.storage.sql.exec<{ value: string }>("SELECT value FROM receipts").pipe(
            Effect.flatMap((cursor) => cursor.one()),
            Effect.map(({ value }) => value),
          ),
      };
    });
  }),
);

class Greeting extends Cloudflare.Workflow<Greeting>()(
  "Greeting",
  Effect.succeed(
    Effect.fn(function* (input: { name: string }) {
      return yield* Cloudflare.Workflows.task("greet", Effect.succeed(`Hello, ${input.name}!`));
    }),
  ),
) {}

export default Cloudflare.Worker(
  "VitestBundleWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const receipts = yield* Receipt;
    const greeting = yield* Greeting;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://worker");
        if (url.pathname === "/receipt") {
          const value = yield* receipts.getByName("test").read().pipe(Effect.orDie);
          return HttpServerResponse.text(value);
        }
        if (url.pathname === "/workflow") {
          const id = url.searchParams.get("id");
          const runEffect = id ? greeting.get(id) : greeting.create({ params: { name: "Worker" } });
          const run = yield* runEffect;
          return yield* HttpServerResponse.json({ id: run.id, status: yield* run.status() });
        }
        return HttpServerResponse.text("effect fetch");
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(ReceiptLive)),
);
