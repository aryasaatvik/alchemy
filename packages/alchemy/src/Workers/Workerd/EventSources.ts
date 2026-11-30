/**
 * The runtime half of the event sources of a workerd Worker: the listeners
 * that hand a queue's batches, and a cron's occurrences, to the program
 * that consumes them. Every engine whose Workers run on workerd registers
 * its event sources through these; what differs between engines is how
 * each tells its platform to deliver the events.
 *
 * @internal
 */
import type * as cf from "@cloudflare/workers-types";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { FunctionContext } from "../../Runtime/Function.ts";
import { RuntimeContext } from "../../RuntimeContext.ts";
import { isWorkerEvent } from "./WorkerEvent.ts";

/** A message of a queue's batch, as workerd delivers it. */
export type QueueMessage<Body = unknown> = cf.Message<Body>;

/**
 * Hand every batch of the queue named `queueName` to `process`. A batch
 * `process` succeeds on is acknowledged; one it fails on is logged and
 * retried. A Worker can consume several queues: each listener sees every
 * `queue` event, and the queue's name scopes it to its own.
 */
export const listenQueue = Effect.fn(function* <Body, Req>(
  queueName: Effect.Effect<string>,
  process: (stream: Stream.Stream<QueueMessage<Body>>) => Effect.Effect<void, unknown, any>,
  options?: {
    /**
     * What happens to messages the handler neither acked nor retried when it
     * succeeds. A failed handler always retries its unsettled messages.
     * @default "ack"
     */
    readonly unsettled?: "ack" | "retry";
  },
) {
  // Resolved per call rather than when the event source's Layer is built:
  // capturing it there would leak the requirement into the Worker's init.
  const ctx = (yield* RuntimeContext) as unknown as FunctionContext;
  yield* ctx.listen<void, Req>((event) => {
    if (!isWorkerEvent(event) || event.type !== "queue") return;
    const batch = event.input as cf.MessageBatch<Body>;

    return Effect.gen(function* () {
      const name = yield* queueName;
      if (batch.queue !== name) return;

      // A message the handler settles itself is left alone; the rest are
      // settled together once the handler finishes.
      const unsettled = new Set(batch.messages);
      const messages = batch.messages.map(
        (message): QueueMessage<Body> => ({
          id: message.id,
          timestamp: message.timestamp,
          attempts: message.attempts,
          body: message.body,
          ack() {
            message.ack();
            unsettled.delete(message);
          },
          retry(retryOptions) {
            message.retry(retryOptions);
            unsettled.delete(message);
          },
        }),
      );
      const settleRemaining = (settlement: "ack" | "retry") =>
        Effect.sync(() => {
          for (const message of unsettled) {
            message[settlement]();
            unsettled.delete(message);
          }
        });

      yield* Effect.suspend(() => process(Stream.fromIterable(messages))).pipe(
        Effect.tap(() => settleRemaining(options?.unsettled ?? "ack")),
        Effect.onError((cause) =>
          // Surface the failure so the operator sees what tripped the
          // retry path; without this the only signal is the message
          // reappearing on the next attempt.
          Effect.logError(
            `[EventSource] handler failed on queue "${name}": ${Cause.pretty(cause)}`,
          ).pipe(Effect.andThen(settleRemaining("retry"))),
        ),
        Effect.ignoreCause,
      );
    });
  });
});

/** Run `process` for each occurrence of the cron `expression`. */
export const listenCron = Effect.fn(function* <Req, E>(
  expression: string,
  process: (controller: cf.ScheduledController) => Effect.Effect<void, E, Req>,
) {
  const ctx = (yield* RuntimeContext) as unknown as FunctionContext;
  yield* ctx.listen<void, Req>((event) => {
    if (!isWorkerEvent(event) || event.type !== "scheduled") return;

    const controller = event.input as cf.ScheduledController;
    if (controller.cron !== expression) return;

    return process(controller).pipe(Effect.ignoreCause);
  });
});
