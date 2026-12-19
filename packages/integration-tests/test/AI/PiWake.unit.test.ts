import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { type Callback, CallbackError, Callbacks } from "alchemy/Callback";
import { createHostRuntimeContext } from "alchemy/Runtime/Process";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { InstanceSetup } from "alchemy/Workers/InstanceSetup";
import { type CallbackStorage, storageCallbacks } from "alchemy/Workers/StorageCallbacks";
import { LanguageModel } from "effect/ai";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

class Echo extends AI.Model<Echo>()("echo") {}

const usage = { inputTokens: { uncached: 1 }, outputTokens: { total: 1 } };

/** Answers "ok", after `answerMs`. */
const replies = (answerMs: number) =>
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: () => Effect.die("unused"),
      streamText: () =>
        Stream.fromEffect(Effect.sleep(answerMs)).pipe(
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

/** What a schedule of the wake does instead of `store`, when it returns an effect. */
type Fault = (
  pi: { wake(): { active: boolean } },
  store: Effect.Effect<void, CallbackError, RuntimeContext>,
) => Effect.Effect<void, CallbackError, RuntimeContext> | undefined;

/**
 * A Durable Object's storage, which outlives each copy of the object: Pi's
 * tables, and callback jobs. `boot` starts a copy of the object over it, as
 * the host does after an eviction.
 */
const durableObject = () => {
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
  const pending = () => [...rows.keys()].filter((key) => key.startsWith("cb:"));
  const memory = Effect.runSync(
    Effect.flatMap(Pi.Storage, (s) => s.instance).pipe(Effect.provide(Pi.MemoryStorage)),
  );
  // Pi's tables are opened once and kept across copies.
  let tables: ReturnType<typeof memory.open> | undefined;
  const open = (prefix: string) =>
    (tables ??= Effect.cached(memory.open(prefix)).pipe(Effect.runSync));

  const boot = (alarmSlice?: Duration.Input) =>
    Effect.gen(function* () {
      const callbacks = storageCallbacks(storage, {
        set: () => Effect.void,
        get: Effect.succeed(null),
      });
      let fault: Fault | undefined;
      let pi: { wake(): { active: boolean } } | undefined;
      const faulty = Layer.effect(
        Callbacks,
        Effect.map(Effect.service(Callbacks), (inner) => ({
          make: (name, handler) =>
            Effect.map(inner.make(name, handler), (callback): Callback<any> => ({
              ...callback,
              schedule: (id, options) =>
                Effect.suspend(() => {
                  const store = callback.schedule(id, options);
                  return (pi && fault?.(pi, store)) ?? store;
                }),
            })),
        })),
      ).pipe(Layer.provide(callbacks.callbacks));
      const layer = Layer.succeed(Pi.Storage, {
        instance: Effect.succeed({ ...memory, open, evictable: true, callbacks: faulty }),
      });
      const setup: Array<Effect.Effect<void, never, RuntimeContext>> = [];
      const harness = yield* Pi.Harness({
        models: [Echo],
        ...(alarmSlice === undefined ? {} : { alarmSlice }),
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(InstanceSetup, { add: (effect) => void setup.push(effect) }),
      );
      // The host runs per-instance setup, which registers the wake callback.
      for (const effect of setup) yield* effect;
      pi = yield* harness.raw;
      return {
        harness,
        fire: callbacks.fire,
        setFault: (next: Fault | undefined) => void (fault = next),
      };
    });
  return { boot, pending };
};

const runtime = Effect.provideService(
  RuntimeContext,
  createHostRuntimeContext("Test.Host")("PiWake"),
);

/** Fire the object's alarm until no job is left. */
const drain = (fire: Effect.Effect<void>, pending: () => ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (let wakes = 0; pending().length > 0 && wakes < 40; wakes++) yield* fire;
  });

describe("a Pi harness's wake", { tags }, () => {
  test.live(
    "an object evicted after Pi stores a turn, before the wake is armed, still runs the turn",
    () =>
      Effect.gen(function* () {
        const object = durableObject();
        const first = yield* object.boot();
        yield* first.harness.createConversation({ name: "a" });
        yield* drain(first.fire, object.pending);

        // The object is lost at the first wake armed once Pi holds the turn.
        first.setFault((pi) => (pi.wake().active ? Effect.die("evicted") : undefined));
        const lost = yield* Effect.exit(
          first.harness.submit("a", { type: "input", content: "Hi", requestId: "r-1" }),
        );
        expect(Exit.isFailure(lost)).toBe(true);

        // The host starts a new copy over the same storage; only its alarm runs work.
        const second = yield* object.boot();
        expect(object.pending().length).toBeGreaterThan(0);
        yield* drain(second.fire, object.pending);
        const conversation = yield* second.harness.conversationByName("a");
        const { messages } = yield* conversation.context;
        expect(JSON.stringify(messages)).toContain("Hi");
        expect(JSON.stringify(messages)).toContain("ok");
      }).pipe(Effect.provide(Echo.layer(replies(0))), runtime),
    { timeout: 30_000 },
  );

  test.live(
    "a wake that runs while a turn is being stored keeps a successor",
    () =>
      Effect.gen(function* () {
        const object = durableObject();
        const first = yield* object.boot("100 millis");
        yield* first.harness.createConversation({ name: "a" });
        yield* drain(first.fire, object.pending);

        // The wake armed before the turn is stored runs at once and finds no
        // work; the object is lost once Pi holds the turn, before the wake is armed again.
        first.setFault((pi, store) =>
          pi.wake().active ? Effect.die("evicted") : Effect.andThen(store, first.fire),
        );
        const lost = yield* Effect.exit(
          first.harness.submit("a", { type: "input", content: "Hi", requestId: "r-1" }),
        );
        expect(Exit.isFailure(lost)).toBe(true);

        const second = yield* object.boot("100 millis");
        expect(object.pending().length).toBeGreaterThan(0);
        yield* Effect.sleep("150 millis");
        yield* drain(second.fire, object.pending);
        const conversation = yield* second.harness.conversationByName("a");
        const { messages } = yield* conversation.context;
        expect(JSON.stringify(messages)).toContain("ok");
      }).pipe(Effect.provide(Echo.layer(replies(0))), runtime),
    { timeout: 30_000 },
  );

  test.live(
    "a submission whose wake cannot be armed fails",
    () =>
      Effect.gen(function* () {
        const object = durableObject();
        const instance = yield* object.boot();
        yield* instance.harness.createConversation({ name: "a" });
        instance.setFault(() =>
          Effect.fail(
            new CallbackError({ callback: "pi:pi:wake", message: "storage unavailable" }),
          ),
        );
        const submitted = yield* Effect.exit(
          instance.harness.submit("a", { type: "input", content: "Hi", requestId: "r-1" }),
        );
        expect(Exit.isFailure(submitted)).toBe(true);
      }).pipe(Effect.provide(Echo.layer(replies(0))), runtime),
    { timeout: 30_000 },
  );

  test.live(
    "a wake that cannot arm its successor keeps itself",
    () =>
      Effect.gen(function* () {
        const object = durableObject();
        // The turn outlasts one slice, so the wake must arm another.
        const instance = yield* object.boot("100 millis");
        yield* instance.harness.createConversation({ name: "a" });
        yield* drain(instance.fire, object.pending);
        yield* instance.harness.submit("a", { type: "input", content: "Hi", requestId: "r-1" });
        expect(object.pending().length).toBeGreaterThan(0);

        instance.setFault(() =>
          Effect.fail(
            new CallbackError({ callback: "pi:pi:wake", message: "storage unavailable" }),
          ),
        );
        yield* instance.fire;
        // The successor was never stored, so the current wake must stay.
        expect(object.pending().length).toBeGreaterThan(0);

        instance.setFault(undefined);
        // The kept wake retries after its backoff; run it now.
        yield* Effect.sleep("2100 millis");
        yield* drain(instance.fire, object.pending);
        const conversation = yield* instance.harness.conversationByName("a");
        yield* conversation.waitForIdle;
        const { messages } = yield* conversation.context;
        expect(JSON.stringify(messages)).toContain("ok");
      }).pipe(Effect.provide(Echo.layer(replies(1_000))), runtime),
    { timeout: 30_000 },
  );
});
