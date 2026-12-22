import * as AI from "@alchemy.run/ai";
import * as Pi from "@alchemy.run/pi";
import { describe, expect, test } from "@alchemy.run/test";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

const tags = ["unit", "provider:pi"];

class Sized extends AI.Model<Sized>()("sized") {}

/** Pi measures a context by the usage its newest answer reports: 1,500 tokens here. */
const usage = { inputTokens: { uncached: 1_000 }, outputTokens: { total: 500 } };

const Replies = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () => Effect.die("unused"),
    streamText: () =>
      Stream.make(
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "ok" },
        { type: "text-end", id: "t" },
        { type: "finish", reason: "stop", usage },
      ),
  }),
);

class Summarize extends Pi.Extension<Summarize>()(
  "summarize",
  {},
  Effect.succeed({
    hooks: { beforeCompact: () => Effect.succeed({ kind: "summary", summary: "THE-SUMMARY" }) },
  }),
) {}

/** Pi's tables in memory, opened once and kept for every harness opened on them, as an evicted object's are. */
const sharedStorage = () => {
  const memory = Effect.runSync(
    Effect.flatMap(Pi.Storage, (storage) => storage.instance).pipe(
      Effect.provide(Pi.MemoryStorage),
    ),
  );
  let tables: ReturnType<typeof memory.open> | undefined;
  const open = (prefix: string) =>
    (tables ??= Effect.cached(memory.open(prefix)).pipe(Effect.runSync));
  return Layer.succeed(Pi.Storage, { instance: Effect.succeed({ ...memory, open }) });
};

const open = Pi.Harness({
  models: [Sized],
  extensions: [Summarize],
  // Compact above `contextWindow - 1,000` tokens, keeping only the newest entry.
  settings: { compaction: { reserveTokens: 1_000, keepRecentTokens: 1, backgroundTokens: 0 } },
});

const turn = (conversation: Pi.Conversation, requestId: string) =>
  Effect.gen(function* () {
    yield* conversation.submit({ type: "input", content: `Hi ${requestId}`, requestId });
    yield* conversation.waitForIdle;
  });

const compacted = (conversation: Pi.Conversation) =>
  Effect.map(conversation.context, ({ messages }) =>
    JSON.stringify(messages).includes("THE-SUMMARY"),
  );

describe("a Pi conversation's context window", { tags }, () => {
  test.effect("compaction triggers at each conversation's own window, after an eviction too", () =>
    Effect.gen(function* () {
      const storage = sharedStorage();
      const harness = yield* open.pipe(Effect.provide(storage));
      // The model's own window is far above anything these turns reach.
      const small = yield* harness.createConversation({ name: "small", contextWindow: 2_000 });
      const large = yield* harness.createConversation({ name: "large", contextWindow: 100_000 });

      // One answer puts each context at 1,500 tokens.
      for (const conversation of [small, large]) {
        yield* turn(conversation, "r-1");
        yield* turn(conversation, "r-2");
      }
      expect(yield* compacted(small)).toBe(true);
      expect(yield* compacted(large)).toBe(false);

      // A change of model alone keeps the window; a change of window alone keeps the model.
      yield* large.configure({ model: Sized });
      expect((yield* large.agent).model?.modelId).toBe("sized#100000");
      yield* large.configure({ contextWindow: 2_000 });
      expect((yield* large.agent).model).toEqual({ provider: "sized", modelId: "sized#2000" });

      // A harness opened on the same storage, as after an eviction, reads the window Pi stored.
      const reopened = yield* open.pipe(Effect.provide(storage));
      const evicted = yield* reopened.conversationByName("large");
      yield* turn(evicted, "r-3");
      expect(yield* compacted(evicted)).toBe(true);

      // `null` restores the model's own window.
      yield* evicted.configure({ contextWindow: null });
      expect((yield* evicted.agent).model).toEqual({ provider: "sized", modelId: "sized" });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Sized.layer(Replies, { contextWindow: 1_000_000 }), RuntimeContext.phantom),
      ),
    ),
  );
});
