import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Receipt, ReceiptLive } from "./receipt";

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
    const inline = yield* Cloudflare.DurableObject(
      "INLINE_RECEIPT",
      { className: "InlineReceipt" },
      Effect.succeed({ read: () => Effect.succeed("inline durable object") }),
    );
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://worker");
        if (url.pathname === "/receipt") {
          const value = yield* receipts.getByName("test").read().pipe(Effect.orDie);
          return HttpServerResponse.text(value);
        }
        if (url.pathname === "/inline") {
          const value = yield* inline.getByName("test").read().pipe(Effect.orDie);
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
