import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Stream from "effect/Stream";

type Mode = "partial-failure" | "delayed-retry" | "unsettled-retry" | "success" | "failure";
interface Body {
  mode: Mode;
  part: number;
}

interface Delivery {
  part: number;
  attempts: number;
  receivedAt: number;
}

class Receipts extends Cloudflare.DurableObject<Receipts>()(
  "Receipts",
  Effect.succeed(
    Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState;
      const deliveries = () => state.storage.get<Delivery[]>("deliveries");
      return {
        record: Effect.fn(function* (delivery: Delivery) {
          yield* state.storage.transaction(
            Effect.gen(function* () {
              yield* state.storage.put("deliveries", [...((yield* deliveries()) ?? []), delivery]);
            }),
          );
        }),
        snapshot: () => Effect.map(deliveries(), (rows) => rows ?? []),
      };
    }),
  ),
) {}

const DefaultQueue = Cloudflare.Queues.Queue("DefaultQueue");
const RetryQueue = Cloudflare.Queues.Queue("RetryQueue");

export default Cloudflare.Worker(
  "SettlementWorker",
  { main: import.meta.url },
  Effect.gen(function* () {
    const receipts = yield* Receipts;
    const defaultQueue = yield* DefaultQueue;
    const retryQueue = yield* RetryQueue;
    const sendDefault = yield* Cloudflare.Queues.WriteQueue(defaultQueue);
    const sendRetry = yield* Cloudflare.Queues.WriteQueue(retryQueue);

    const consume = (stream: Stream.Stream<Cloudflare.Queues.Message<Body>>) =>
      Effect.gen(function* () {
        const messages = yield* Stream.runCollect(stream);
        let fail = false;
        for (const message of messages) {
          const { mode, part } = message.body;
          const { attempts } = message;
          yield* receipts.getByName(mode).record({ part, attempts, receivedAt: Date.now() });
          if (mode === "unsettled-retry") {
            if (part === 1 || attempts > 1) yield* Cloudflare.Queues.ackMessage(message);
          } else if (attempts === 1) {
            if (mode === "partial-failure" && part === 1) message.ack();
            if (mode === "delayed-retry" && part === 2) {
              yield* Cloudflare.Queues.retryMessage(message, "1500 millis");
            }
            fail ||= mode === "partial-failure" || mode === "failure";
          }
        }
        if (fail) yield* Effect.fail("fixture handler failed");
      });

    const settings = { batchSize: 2, maxWaitTime: "200 millis", maxRetries: 2 } as const;
    yield* Cloudflare.Queues.consumeQueueMessages(defaultQueue, settings, consume);
    yield* Cloudflare.Queues.consumeQueueMessages(
      retryQueue,
      { ...settings, unsettled: "retry" },
      consume,
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const mode = new URL(request.url, "http://worker").pathname.slice(1) as Mode;
        if (request.method === "POST") {
          const client = mode === "unsettled-retry" ? sendRetry : sendDefault;
          yield* client
            .sendBatch([{ body: { mode, part: 1 } }, { body: { mode, part: 2 } }])
            .pipe(Effect.orDie);
          return HttpServerResponse.empty({ status: 202 });
        }
        return yield* HttpServerResponse.json(yield* receipts.getByName(mode).snapshot());
      }),
    };
  }).pipe(
    Effect.provide(Cloudflare.Queues.WriteQueueBinding),
    Effect.provide(Cloudflare.Queues.EventSourceLive),
  ),
);
