import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { InstanceSetup } from "alchemy/Workers/InstanceSetup";
import { type CallbackStorage, storageCallbacks } from "alchemy/Workers/StorageCallbacks";
import { LanguageModel } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

class Slow extends AI.Model<Slow>()("slow") {}

const usage = { inputTokens: { uncached: 1 }, outputTokens: { total: 1 } };

/** How long the model takes to answer: far longer than the slice under test. */
const ANSWER_MS = 3_000;

const SlowReplies = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.die("unused"),
    streamText: () =>
      Stream.fromEffect(Effect.sleep(ANSWER_MS)).pipe(
        Stream.flatMap(() =>
          Stream.make(
            { type: "text-start", id: "t" } as const,
            { type: "text-delta", id: "t", delta: "ok" } as const,
            { type: "text-end", id: "t" } as const,
            { type: "finish", reason: "stop", usage } as const,
          ),
        ),
      ),
  }),
);

/**
 * An evictable instance, as a Durable Object host gives one: Pi's tables in
 * memory, and durable callbacks on an in-memory store with one alarm.
 */
const evictableInstance = () => {
  const rows = new Map<string, unknown>();
  const storage: CallbackStorage = {
    get: <T>(key: string) => Effect.sync(() => rows.get(key) as T | undefined),
    put: (key, value) => Effect.sync(() => void rows.set(key, value)),
    delete: (key) => Effect.sync(() => rows.delete(key)),
    list: <T>({ prefix }: { readonly prefix: string }) =>
      Effect.sync(
        () =>
          new Map([...rows].filter(([key]) => key.startsWith(prefix))) as unknown as Map<string, T>,
      ),
  };
  const callbacks = storageCallbacks(storage, {
    set: () => Effect.void,
    get: Effect.succeed(null),
  });
  const pending = () => [...rows.keys()].filter((key) => key.startsWith("cb:"));
  const memory = Effect.runSync(
    Effect.flatMap(Pi.Storage, (s) => s.instance).pipe(Effect.provide(Pi.MemoryStorage)),
  );
  const layer = Layer.succeed(Pi.Storage, {
    instance: Effect.succeed({ ...memory, evictable: true, callbacks: callbacks.callbacks }),
  });
  return { layer, fire: callbacks.fire, pending };
};

describe("a Pi harness's alarm slice", { tags }, () => {
  test.live(
    "a wake returns after one slice while a turn is still running, and re-arms",
    () =>
      Effect.gen(function* () {
        const instance = evictableInstance();
        const setup: Array<Effect.Effect<void, never, RuntimeContext>> = [];
        const harness = yield* Pi.Harness({ models: [Slow], alarmSlice: "200 millis" }).pipe(
          Effect.provide(instance.layer),
          Effect.provideService(InstanceSetup, { add: (effect) => void setup.push(effect) }),
        );
        // The host runs per-instance setup, which registers the wake callback.
        for (const effect of setup) yield* effect;

        const conversation = yield* harness.createConversation({ name: "a" });
        yield* conversation.submit({ type: "input", content: "Hi", requestId: "r-1" });
        expect(instance.pending().length).toBeGreaterThan(0);

        const started = Date.now();
        yield* instance.fire;
        const elapsed = Date.now() - started;

        // The wake gave up after one slice instead of holding the alarm for the whole turn...
        expect(elapsed).toBeLessThan(ANSWER_MS / 2);
        // ...and armed the next one, because Pi still has the turn to finish.
        expect(instance.pending().length).toBeGreaterThan(0);

        // Later wakes finish the turn.
        for (let wakes = 0; instance.pending().length > 0 && wakes < 40; wakes++)
          yield* instance.fire;
        yield* conversation.waitForIdle;
        const { messages } = yield* conversation.context;
        expect(JSON.stringify(messages)).toContain("ok");
      }).pipe(
        Effect.provide(Slow.layer(SlowReplies)),
        Effect.provideService(
          RuntimeContext,
          createHostRuntimeContext("Test.Host")("PiAlarmSlice"),
        ),
      ),
    { timeout: 30_000 },
  );
});
