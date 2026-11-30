import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Stream from "effect/Stream";
import type {} from "./sentry-receipts.ts";

export default class SentryWorker extends Cloudflare.Worker<SentryWorker>()(
  "SentryWorker",
  { main: import.meta.url },
  Effect.succeed({
    greet: (name: string) => Effect.succeed(`Hello, ${name}!`),
    fetch: Effect.gen(function* () {
      const request = yield* Cloudflare.Request;
      const context = yield* Cloudflare.WorkerExecutionContext;
      if (new URL(request.url).pathname === "/stream") {
        return HttpServerResponse.stream(
          Stream.concat(Stream.make("first"), Stream.fromEffect(Effect.never)).pipe(
            Stream.encodeText,
            Stream.ensuring(
              Effect.sync(() => {
                globalThis.entryWrapperStreamClosed = true;
              }),
            ),
          ),
          { contentType: "text/event-stream" },
        );
      }
      yield* context.waitUntil(
        Effect.sync(() => {
          globalThis.entryWrapperBackgroundCompleted = true;
        }).pipe(Effect.delay("10 millis")),
      );
      const props = yield* context.props;
      return HttpServerResponse.text(`effect fetch${props.suffix ?? ""}`);
    }),
  }),
) {}
